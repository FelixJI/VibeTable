package mutation

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"sync"
	"time"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
	"github.com/vibetable/vibetable/sidecar/internal/autodateobs"
	"github.com/vibetable/vibetable/sidecar/internal/exactdecimal"
	"github.com/vibetable/vibetable/sidecar/internal/fieldvalue"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

const (
	maxRequestBytes = 1 << 20
	maxOperations   = 1000
	maxValues       = 512
)

var (
	rowRevisionPattern = regexp.MustCompile(`^row_[0-9]{4,}$`)
	rowDigestPattern   = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type SchemaSource interface {
	Describe(ctx context.Context, app core.App, tableID string) (schemaexecution.Table, error)
}

type Kernel struct {
	app         core.App
	schemas     SchemaSource
	now         func() time.Time
	newID       func(kind string) string
	fault       func(point string) error
	formulas    FormulaCalculator
	attachments AttachmentManager
	publisher   Publisher
	invalidator ComputationInvalidator
	publishCtx  context.Context
	coordinator *mutationCoordinator
}

type ComputationInvalidator interface {
	EnqueueInvalidations(
		context.Context,
		core.App,
		DataChangedEvent,
	) ([]string, error)
}

type mutationCoordinator struct {
	gate chan struct{}

	mu     sync.Mutex
	active map[string]string
}

var coordinatorRegistry sync.Map

type PreviewResult struct {
	Definition schemaexecution.Table
	Operations []NormalizedOperation
}

type NormalizedOperation struct {
	Kind             OperationKind
	RecordID         *string
	Values           map[string]any
	ExpectedRevision *string
	ExpectedDigest   *string
	Attachment       *AttachmentChange
}

type AttachmentChange struct {
	FieldID             string
	UploadHandles       []string
	RemoveStoredNames   []string
	RemoveAttachmentIDs []string
}

type AttachmentFinalizer func(core.App, *core.Record) error

type AttachmentManager interface {
	RetireRemovedReadersOnCommit(core.App, *core.Collection, []NormalizedOperation)
	Prepare(
		context.Context,
		core.App,
		schemaexecution.Table,
		*core.Record,
		AttachmentChange,
	) (AttachmentFinalizer, error)
	DeleteRecord(
		context.Context,
		core.App,
		schemaexecution.Table,
		*core.Record,
	) error
}

type FormulaCalculator interface {
	Calculate(
		ctx context.Context,
		app core.App,
		definition schemaexecution.Table,
		record *core.Record,
	) (map[string]any, error)
}

// MaterializationBatch binds optional calculator state to one derived-only
// transaction. Ordinary edits can change source values between rows.
type MaterializationBatch interface {
	BeginMaterialization(context.Context, string) context.Context
}

type Publisher interface {
	Publish(ctx context.Context, event DataChangedEvent) error
}

type Option func(*Kernel)

func WithClock(clock func() time.Time) Option {
	return func(kernel *Kernel) { kernel.now = clock }
}

func WithIDGenerator(generator func(kind string) string) Option {
	return func(kernel *Kernel) { kernel.newID = generator }
}

func WithFaultInjector(injector func(point string) error) Option {
	return func(kernel *Kernel) { kernel.fault = injector }
}

func WithFormulaCalculator(calculator FormulaCalculator) Option {
	return func(kernel *Kernel) {
		kernel.formulas = calculator
	}
}

func WithComputationInvalidator(invalidator ComputationInvalidator) Option {
	return func(kernel *Kernel) {
		kernel.invalidator = invalidator
	}
}

func WithAttachmentManager(manager AttachmentManager) Option {
	return func(kernel *Kernel) { kernel.attachments = manager }
}

func WithPublisher(publisher Publisher) Option {
	return func(kernel *Kernel) { kernel.publisher = publisher }
}

// WithPublishContext binds committed outbox delivery to the lifetime of the
// application component that owns the publisher. Request cancellation remains
// independent from this context.
func WithPublishContext(ctx context.Context) Option {
	return func(kernel *Kernel) {
		if ctx != nil {
			kernel.publishCtx = ctx
		}
	}
}

func New(app core.App, schemas SchemaSource, options ...Option) *Kernel {
	kernel := &Kernel{
		app: app, schemas: schemas,
		coordinator: coordinatorFor(app),
		now:         func() time.Time { return time.Now().UTC() },
		newID:       newMutationID,
		fault:       func(string) error { return nil },
		publishCtx:  context.Background(),
	}
	for _, option := range options {
		option(kernel)
	}
	return kernel
}

func newMutationID(kind string) string {
	if kind == "record" {
		return security.RandomStringWithAlphabet(
			core.DefaultIdLength,
			core.DefaultIdAlphabet,
		)
	}
	return kind + "_" + security.RandomString(12)
}

func coordinatorFor(app core.App) *mutationCoordinator {
	created := &mutationCoordinator{
		gate: make(chan struct{}, 1), active: map[string]string{},
	}
	if app == nil {
		return created
	}
	loaded, _ := coordinatorRegistry.LoadOrStore(app, created)
	return loaded.(*mutationCoordinator)
}

func (coordinator *mutationCoordinator) begin(
	key, requestHash string,
) (bool, error) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	activeHash, exists := coordinator.active[key]
	if !exists {
		coordinator.active[key] = requestHash
		return true, nil
	}
	if activeHash != requestHash {
		return false, mutationError(
			"mutation.idempotency_conflict", stringPointer("idempotencyKey"),
			"idempotency key is in use by a different request", nil, false,
		)
	}
	return false, nil
}

func (coordinator *mutationCoordinator) end(key, requestHash string) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.active[key] == requestHash {
		delete(coordinator.active, key)
	}
}

func (coordinator *mutationCoordinator) acquire(ctx context.Context) error {
	select {
	case coordinator.gate <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (coordinator *mutationCoordinator) release() {
	<-coordinator.gate
}

func (kernel *Kernel) Preview(ctx context.Context, request Request) (PreviewResult, error) {
	return kernel.preview(ctx, kernel.app, request)
}

func (kernel *Kernel) preview(ctx context.Context, app core.App, request Request) (PreviewResult, error) {
	// The bound writer lets an authenticated plugin surface learn about a
	// protected target from its own Authorize hook without a second registry load.
	ctx = WithProtectedFieldWriter(ctx, app, request.ProtectedFieldWriter)
	if request.Authorize != nil {
		if err := request.Authorize(ctx, app); err != nil {
			return PreviewResult{}, err
		}
	}
	if err := validateRequestShape(request); err != nil {
		return PreviewResult{}, err
	}
	if kernel.schemas == nil {
		return PreviewResult{}, mutationError("mutation.schema.unavailable", nil, "schema source is unavailable", nil, false)
	}
	definition, err := kernel.schemas.Describe(ctx, app, request.TableID)
	if err != nil {
		return PreviewResult{}, err
	}
	if definition.Snapshot.TableID != request.TableID {
		return PreviewResult{}, mutationError("mutation.table.not_found", stringPointer("tableId"), "table was not found", nil, false)
	}
	if definition.Kind != "base" {
		return PreviewResult{}, mutationError(
			"mutation.table.read_only", stringPointer("tableId"),
			"only base tables accept mutations", nil, false,
		)
	}
	if definition.Snapshot.SchemaRevision != request.SchemaRevision {
		return PreviewResult{}, mutationError(
			"mutation.schema_revision_conflict", stringPointer("schemaRevision"),
			"schema revision does not match", map[string]any{
				"expected": request.SchemaRevision, "actual": definition.Snapshot.SchemaRevision,
			}, false,
		)
	}
	if !request.InternalBypassMigrationFence {
		if err := checkFieldMigrationFence(ctx, app, request.TableID); err != nil {
			return PreviewResult{}, err
		}
	}
	fields := make(map[string]v2.FieldDefinition)
	var decimalInputs map[string][]transactionrules.Decimal
	if app != nil {
		decimalInputs, err = transactionrules.DecimalInputs(ctx, app, request.TableID)
		if err != nil {
			return PreviewResult{}, businessRuleError(err)
		}
	}
	for _, field := range definition.Snapshot.Fields {
		fields[field.Identity.FieldID] = field
		fields[field.Identity.PhysicalName] = field
	}
	pendingRecordIDs := make(map[string]struct{}, len(request.Operations))
	for _, operation := range request.Operations {
		if operation.Kind == OperationInsert &&
			operation.RecordID != nil && *operation.RecordID != "" {
			pendingRecordIDs[*operation.RecordID] = struct{}{}
		}
	}
	normalized := make([]NormalizedOperation, 0, len(request.Operations))
	for operationIndex, operation := range request.Operations {
		path := fmt.Sprintf("operations[%d]", operationIndex)
		if operation.Kind == OperationSetAttachments {
			if operation.RecordID == nil || *operation.RecordID == "" {
				return PreviewResult{}, mutationError(
					"mutation.record.missing_id", stringPointer(path+".recordId"),
					"record id is required", nil, false,
				)
			}
			if kernel.attachments == nil {
				return PreviewResult{}, mutationError(
					"mutation.attachment.unavailable", stringPointer(path),
					"managed attachment service is unavailable", nil, false,
				)
			}
			field, ok := fields[operation.FieldID]
			if !ok || field.LogicalType != v2.LogicalFile || field.File == nil {
				return PreviewResult{}, mutationError(
					"mutation.attachment.invalid_field", stringPointer(path+".fieldId"),
					"attachment field was not found", nil, false,
				)
			}
			if len(operation.UploadHandles) == 0 &&
				len(operation.RemoveStoredNames) == 0 {
				return PreviewResult{}, mutationError(
					"mutation.attachment.empty", stringPointer(path),
					"attachment operation must upload or remove at least one file", nil, false,
				)
			}
			normalized = append(normalized, NormalizedOperation{
				Kind: operation.Kind, RecordID: operation.RecordID,
				ExpectedRevision: operation.ExpectedRevision,
				ExpectedDigest:   operation.ExpectedDigest,
				Attachment: &AttachmentChange{
					FieldID:             field.Identity.FieldID,
					UploadHandles:       append([]string(nil), operation.UploadHandles...),
					RemoveStoredNames:   append([]string(nil), operation.RemoveStoredNames...),
					RemoveAttachmentIDs: append([]string(nil), operation.RemoveAttachmentIDs...),
				},
			})
			continue
		}
		if operation.Kind != OperationInsert && (operation.RecordID == nil || *operation.RecordID == "") {
			return PreviewResult{}, mutationError("mutation.record.missing_id", stringPointer(path+".recordId"), "record id is required", nil, false)
		}
		if operation.Kind == OperationArchive || operation.Kind == OperationRestore {
			if definition.ArchivePolicy.Mode == "none" {
				return PreviewResult{}, mutationError("mutation.archive.unsupported", stringPointer(path), "table has no archive policy", nil, false)
			}
		}
		values := make(map[string]any)
		suppliedV2 := make(map[string]struct{})
		type suppliedValue struct {
			key   string
			value any
			raw   bool
		}
		supplied := make(
			[]suppliedValue, 0, len(operation.Values),
		)
		for key, value := range operation.Values {
			supplied = append(supplied, suppliedValue{key: key, value: value})
		}
		for key, value := range operation.RawValues {
			supplied = append(
				supplied, suppliedValue{key: key, value: value, raw: true},
			)
		}
		sort.Slice(supplied, func(left, right int) bool {
			if supplied[left].raw != supplied[right].raw {
				return !supplied[left].raw
			}
			return supplied[left].key < supplied[right].key
		})
		seenFields := make(map[string]string, len(supplied))
		for _, entry := range supplied {
			valueContainer := "values"
			if entry.raw {
				valueContainer = "rawValues"
			}
			valuePath := path + "." + valueContainer + "." + entry.key
			field, ok := fields[entry.key]
			if !ok {
				return PreviewResult{}, mutationError(
					"mutation.field.unknown", stringPointer(valuePath),
					"mutation references an unknown field",
					map[string]any{"field": entry.key}, false,
				)
			}
			if previous, duplicate := seenFields[field.Identity.FieldID]; duplicate {
				return PreviewResult{}, mutationError(
					"mutation.field.duplicate", stringPointer(valuePath),
					"field was specified by more than one alias",
					map[string]any{"previousPath": previous}, false,
				)
			}
			seenFields[field.Identity.FieldID] = valuePath
		}
		for _, entry := range supplied {
			key, value := entry.key, entry.value
			valueContainer := "values"
			if entry.raw {
				valueContainer = "rawValues"
			}
			valuePath := path + "." + valueContainer + "." + key
			field := fields[key]
			if isReadOnlyField(field) {
				if field.LogicalType == v2.LogicalAutoDate {
					autodateobs.Increment(autodateobs.ClientWriteRejected)
				}
				return PreviewResult{}, mutationError(
					"mutation.field.read_only", stringPointer(valuePath),
					"field is read-only", map[string]any{"fieldId": field.Identity.FieldID}, false,
				)
			}
			if field.LogicalType == v2.LogicalFile {
				return PreviewResult{}, mutationError(
					"mutation.attachment.requires_operation", stringPointer(valuePath),
					"attachment fields require setAttachments", map[string]any{"fieldId": field.Identity.FieldID}, false,
				)
			}
			if isArchiveField(definition, field) {
				switch definition.ArchivePolicy.Mode {
				case "deletedAt":
					return PreviewResult{}, mutationError(
						"mutation.archive.requires_operation",
						stringPointer(valuePath),
						"deleted-at archive fields require archive or restore",
						nil, false,
					)
				case "status":
					if productValuesEqual(value, definition.ArchivePolicy.ArchivedValue) {
						return PreviewResult{}, mutationError(
							"mutation.archive.requires_operation",
							stringPointer(valuePath),
							"the archived status requires an archive operation",
							nil, false,
						)
					}
				}
			}
			mode := fieldvalue.Update
			if operation.Kind == OperationInsert {
				mode = fieldvalue.Insert
			}
			input := fieldvalue.Input{Supplied: true, Value: value}
			if entry.raw {
				rawInput, normalizeRawErr := fieldvalue.New().NormalizeRawInput(ctx, field, value)
				if normalizeRawErr != nil {
					return PreviewResult{}, mutationError(
						"mutation.field.invalid_value", stringPointer(valuePath),
						normalizeRawErr.Error(), map[string]any{"fieldId": field.Identity.FieldID}, false,
					)
				}
				input = rawInput
			}
			for _, decimal := range decimalInputs[field.Identity.FieldID] {
				if decimal.Nullable && value == nil && input.Value == nil {
					continue
				}
				if _, err := decimal.Parse(input.Value); err != nil {
					return PreviewResult{}, businessRuleError(err)
				}
			}
			result, normalizeErr := fieldvalue.New().NormalizeWrite(ctx, field, mode, input)
			if normalizeErr != nil {
				return PreviewResult{}, mutationError(
					"mutation.field.invalid_value", stringPointer(valuePath),
					normalizeErr.Error(), map[string]any{"fieldId": field.Identity.FieldID}, false,
				)
			}
			if _, duplicate := values[field.Identity.PhysicalName]; duplicate {
				return PreviewResult{}, mutationError(
					"mutation.field.duplicate", stringPointer(valuePath),
					"field was specified by more than one alias", nil, false,
				)
			}
			if field.LogicalType == v2.LogicalRelation {
				normalizedRelation, relationErr := validateRelationValue(
					ctx,
					app,
					definition,
					field,
					result.ProductValue,
					pendingRecordIDs,
				)
				if relationErr != nil {
					return PreviewResult{}, withMutationPath(
						relationErr,
						valuePath,
					)
				}
				result.ProductValue = normalizedRelation
				if result.Present {
					result.PhysicalValues[field.Identity.PhysicalName] = normalizedRelation
				}
			}
			for physicalName, physicalValue := range result.PhysicalValues {
				values[physicalName] = physicalValue
			}
			suppliedV2[field.Identity.FieldID] = struct{}{}
		}
		if operation.Kind == OperationInsert {
			for fieldID, decimals := range decimalInputs {
				if _, supplied := suppliedV2[fieldID]; !supplied {
					for _, decimal := range decimals {
						if decimal.Nullable {
							return PreviewResult{}, businessRuleError(exactdecimal.ErrInvalid)
						}
					}
				}
			}
			for _, field := range definition.Snapshot.Fields {
				if _, supplied := suppliedV2[field.Identity.FieldID]; supplied {
					continue
				}
				result, normalizeErr := fieldvalue.New().NormalizeWrite(
					ctx, field, fieldvalue.Insert,
					fieldvalue.Input{Supplied: false},
				)
				if normalizeErr != nil {
					return PreviewResult{}, mutationError(
						"mutation.field.invalid_value",
						stringPointer(path+".values."+field.Identity.PhysicalName),
						normalizeErr.Error(),
						map[string]any{"fieldId": field.Identity.FieldID},
						false,
					)
				}
				if result.Write && field.LogicalType == v2.LogicalRelation {
					normalizedRelation, relationErr := validateRelationValue(
						ctx,
						app,
						definition,
						field,
						result.ProductValue,
						pendingRecordIDs,
					)
					if relationErr != nil {
						return PreviewResult{}, withMutationPath(
							relationErr,
							path+".values."+field.Identity.PhysicalName,
						)
					}
					result.ProductValue = normalizedRelation
					if result.Present {
						result.PhysicalValues[field.Identity.PhysicalName] = normalizedRelation
					}
				}
				for physicalName, physicalValue := range result.PhysicalValues {
					values[physicalName] = physicalValue
				}
			}
		}
		normalized = append(normalized, NormalizedOperation{
			Kind: operation.Kind, RecordID: operation.RecordID, Values: values,
			ExpectedRevision: operation.ExpectedRevision,
			ExpectedDigest:   operation.ExpectedDigest,
		})
	}
	return PreviewResult{
		Definition: definition,
		Operations: normalized,
	}, nil
}

func isArchiveField(
	definition schemaexecution.Table,
	field v2.FieldDefinition,
) bool {
	return definition.ArchivePolicy.FieldID != nil &&
		field.Identity.FieldID == *definition.ArchivePolicy.FieldID
}

func isReadOnlyField(field v2.FieldDefinition) bool {
	return field.LogicalType == v2.LogicalAutoNumber || field.LogicalType == v2.LogicalAutoDate ||
		field.LogicalType == v2.LogicalFormula ||
		field.LogicalType == v2.LogicalLookup
}

func validateRequestShape(request Request) error {
	if request.ContractVersion != ContractVersion {
		return mutationError("mutation.contract.unsupported_version", stringPointer("contractVersion"), "contract version must be 1.0", nil, false)
	}
	if request.RequestID == "" || request.IdempotencyKey == "" || request.TableID == "" || request.SchemaRevision == "" {
		return mutationError("mutation.request.invalid", nil, "request identifiers and schema revision are required", nil, false)
	}
	if _, err := v2.ParseSchemaRevision(request.SchemaRevision); err != nil {
		return mutationError(
			"mutation.request.invalid", stringPointer("schemaRevision"),
			"schema revision is invalid", nil, false,
		)
	}
	if request.ExpectedRevision != nil &&
		!rowRevisionPattern.MatchString(*request.ExpectedRevision) {
		return mutationError(
			"mutation.request.invalid", stringPointer("expectedRevision"),
			"expected row revision is invalid", nil, false,
		)
	}
	if request.ExpectedDigest != nil &&
		!rowDigestPattern.MatchString(*request.ExpectedDigest) {
		return mutationError(
			"mutation.request.invalid", stringPointer("expectedDigest"),
			"expected row digest is invalid", nil, false,
		)
	}
	if request.Actor.ID == "" {
		return mutationError("mutation.actor.invalid", stringPointer("actor.id"), "actor id is required", nil, false)
	}
	for index, operation := range request.Operations {
		if operation.ExpectedRevision != nil &&
			!rowRevisionPattern.MatchString(*operation.ExpectedRevision) {
			return mutationError(
				"mutation.request.invalid",
				stringPointer(fmt.Sprintf("operations[%d].expectedRevision", index)),
				"expected row revision is invalid", nil, false,
			)
		}
		if operation.ExpectedDigest != nil &&
			!rowDigestPattern.MatchString(*operation.ExpectedDigest) {
			return mutationError(
				"mutation.request.invalid",
				stringPointer(fmt.Sprintf("operations[%d].expectedDigest", index)),
				"expected row digest is invalid", nil, false,
			)
		}
		if operation.Kind == OperationInsert &&
			(operation.ExpectedRevision != nil || operation.ExpectedDigest != nil) {
			return mutationError(
				"mutation.guard.invalid",
				stringPointer(fmt.Sprintf("operations[%d]", index)),
				"insert operations cannot carry row guards", nil, false,
			)
		}
	}
	switch request.Actor.Type {
	case "user", "system", "plugin", "import", "restore":
	default:
		return mutationError("mutation.actor.invalid", stringPointer("actor.type"), "unknown actor type", nil, false)
	}
	if len(request.Operations) == 0 || len(request.Operations) > maxOperations {
		return mutationError("mutation.batch.limit", stringPointer("operations"), "operation count is outside the supported limit", map[string]any{"max": maxOperations}, false)
	}
	raw, err := json.Marshal(request)
	if err != nil {
		return mutationError(
			"mutation.request.invalid", nil,
			"mutation request cannot be serialized", nil, false,
		)
	}
	if len(raw) > maxRequestBytes {
		return mutationError("mutation.body.limit", nil, "mutation request exceeds the supported body limit", map[string]any{"maxBytes": maxRequestBytes}, false)
	}
	for index, operation := range request.Operations {
		path := fmt.Sprintf("operations[%d]", index)
		switch operation.Kind {
		case OperationInsert, OperationUpdate:
			if operation.Values == nil {
				return mutationError(
					"mutation.operation.invalid", stringPointer(path+".values"),
					"insert and update values must be an object", nil, false,
				)
			}
			if operation.Kind == OperationUpdate &&
				len(operation.Values)+len(operation.RawValues) == 0 &&
				(request.Actor.Type != "system" ||
					(request.Actor.ID != "formula-backfill" &&
						request.Actor.ID != "formula-fanout")) {
				return mutationError(
					"mutation.operation.empty", stringPointer(path+".values"),
					"empty updates are reserved for formula recalculation jobs", nil, false,
				)
			}
			if len(operation.Values)+len(operation.RawValues) > maxValues {
				return mutationError("mutation.values.limit", stringPointer(path), "operation has too many values", map[string]any{"max": maxValues}, false)
			}
			if operation.FieldID != "" ||
				operation.UploadHandles != nil ||
				operation.RemoveStoredNames != nil || operation.RemoveAttachmentIDs != nil {
				return mutationError(
					"mutation.operation.invalid", stringPointer(path),
					"insert and update contain attachment-only fields", nil, false,
				)
			}
		case OperationArchive, OperationRestore, OperationDelete:
			if operation.Values != nil || operation.RawValues != nil ||
				operation.FieldID != "" ||
				operation.UploadHandles != nil ||
				operation.RemoveStoredNames != nil || operation.RemoveAttachmentIDs != nil {
				return mutationError(
					"mutation.operation.invalid", stringPointer(path),
					"record operation contains unsupported fields", nil, false,
				)
			}
		case OperationSetAttachments:
			if operation.Values != nil || operation.RawValues != nil {
				return mutationError(
					"mutation.operation.invalid", stringPointer(path),
					"attachment operation contains unsupported values", nil, false,
				)
			}
		default:
			return mutationError("mutation.operation.unsupported", stringPointer(path+".kind"), "unknown mutation operation", nil, false)
		}
	}
	return nil
}

func mutationError(code string, path *string, message string, details map[string]any, retryable bool) *ProductError {
	if details == nil {
		details = map[string]any{}
	}
	return &ProductError{
		ContractVersion: ContractVersion, Code: code, Path: path,
		Message: message, Details: details, Retryable: retryable,
	}
}

func stringPointer(value string) *string {
	return &value
}
