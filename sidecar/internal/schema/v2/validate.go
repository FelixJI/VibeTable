package v2

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/mail"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata"
	"unicode"
	"unicode/utf8"

	"github.com/vibetable/vibetable/sidecar/internal/jsonschemavalidation"
)

type ProductError struct {
	Code    string         `json:"code"`
	Path    string         `json:"path"`
	Message string         `json:"message"`
	Details map[string]any `json:"details"`
}

func (err *ProductError) Error() string {
	return err.Code + " at " + err.Path + ": " + err.Message
}

const MaxTableDisplayNameRunes = 128

// ValidTableDisplayName checks a trimmed display name at preview and creation.
func ValidTableDisplayName(name string) bool {
	return name != "" && utf8.RuneCountInString(name) <= MaxTableDisplayNameRunes &&
		strings.IndexFunc(name, unicode.IsControl) == -1
}

// ValidateSnapshot applies the complete public SchemaSnapshot contract after
// its storage-backed fields and generated capabilities have been assembled.
func ValidateSnapshot(snapshot SchemaSnapshot) error {
	switch {
	case snapshot.Contract != Contract:
		return errors.New("schema snapshot contract is invalid")
	case snapshot.TableID == "":
		return errors.New("schema snapshot tableId is invalid")
	case snapshot.DisplayName == "":
		return errors.New("schema snapshot displayName is invalid")
	case snapshot.Kind != "base" && snapshot.Kind != "view":
		return errors.New("schema snapshot kind is invalid")
	case snapshot.SchemaRevision == "":
		return errors.New("schema snapshot schemaRevision is invalid")
	case snapshot.DataRevision < 0:
		return errors.New("schema snapshot dataRevision is invalid")
	case snapshot.ArchivePolicy.Mode != "none" &&
		snapshot.ArchivePolicy.Mode != "status" &&
		snapshot.ArchivePolicy.Mode != "deletedAt":
		return errors.New("schema snapshot archivePolicy is invalid")
	case snapshot.Fields == nil:
		return errors.New("schema snapshot fields are invalid")
	case snapshot.Capabilities == nil:
		return errors.New("schema snapshot capabilities are invalid")
	}
	if _, err := json.Marshal(snapshot.ArchivePolicy.ArchivedValue); err != nil {
		return errors.New("schema snapshot archivePolicy is invalid")
	}
	for index, field := range snapshot.Fields {
		if err := Validate(field); err != nil {
			return fmt.Errorf("validate schema snapshot fields[%d]: %w", index, err)
		}
		if err := validateSnapshotFieldWire(field); err != nil {
			return fmt.Errorf("validate schema snapshot fields[%d]: %w", index, err)
		}
	}
	if len(snapshot.Capabilities) != len(LogicalTypes) {
		return errors.New("schema snapshot capabilities are invalid")
	}
	for index, logicalType := range LogicalTypes {
		expected, err := CapabilityFor(logicalType)
		if err != nil {
			return fmt.Errorf("build schema snapshot capability %q: %w", logicalType, err)
		}
		if !reflect.DeepEqual(snapshot.Capabilities[index], expected) {
			return fmt.Errorf("schema snapshot capabilities[%d] is invalid", index)
		}
	}
	return nil
}

// validateSnapshotFieldWire covers the JSON Schema constraints that are
// intentionally outside Validate's field-behavior rules.
func validateSnapshotFieldWire(field FieldDefinition) error {
	length := field.Constraints.Length
	if length.Min != nil && *length.Min < 0 || length.Max != nil && *length.Max < 0 {
		return errors.New("constraints.length is invalid")
	}
	selection := field.Constraints.Selection
	if selection.Min < 0 || selection.Max != nil && *selection.Max < 0 {
		return errors.New("constraints.selection is invalid")
	}
	if field.Storage.Options.MaxSize < 0 {
		return errors.New("storage.options.maxSize is invalid")
	}
	if err := validateSnapshotStringList(
		"constraints.domains.only", field.Constraints.Domains.Only,
	); err != nil {
		return err
	}
	if err := validateSnapshotStringList(
		"constraints.domains.except", field.Constraints.Domains.Except,
	); err != nil {
		return err
	}
	if field.File != nil {
		if err := validateSnapshotStringList(
			"file.allowedMimeTypes", field.File.AllowedMIMETypes,
		); err != nil {
			return err
		}
		if err := validateSnapshotStringList("file.thumbs", field.File.Thumbs); err != nil {
			return err
		}
	}
	if field.JSON != nil && field.JSON.Schema == nil {
		return errors.New("json.schema is invalid")
	}
	return nil
}

func validateSnapshotStringList(path string, values []string) error {
	if values == nil {
		return fmt.Errorf("%s is invalid", path)
	}
	return nil
}

func Validate(definition FieldDefinition) error {
	if definition.Contract != Contract {
		return invalid("contract", "contract must be "+Contract)
	}
	if !fieldIDPattern.MatchString(definition.Identity.FieldID) {
		return invalid("identity.fieldId", "fieldId must be an opaque field identity")
	}
	if !physicalNamePattern.MatchString(definition.Identity.PhysicalName) {
		return invalid("identity.physicalName", "physicalName must be a stable product name")
	}
	if !providerFieldIDPattern.MatchString(definition.Identity.ProviderFieldID) {
		return invalid("identity.providerFieldId", "providerFieldId must be an opaque provider identity")
	}
	if strings.TrimSpace(definition.DisplayName) == "" {
		return invalid("displayName", "displayName is required")
	}
	if len([]rune(definition.Help)) > 300 {
		return invalid("help", "help must contain at most 300 characters")
	}
	capability, err := CapabilityFor(definition.LogicalType)
	if err != nil {
		return unsupported("logicalType", err.Error())
	}
	if definition.Lifecycle.State != LifecycleActive && definition.Lifecycle.State != LifecycleRetired {
		return invalid("lifecycle.state", "lifecycle state must be active or retired")
	}
	if definition.Lifecycle.State == LifecycleActive && definition.Lifecycle.RetiredAt != nil {
		return invalid("lifecycle.retiredAt", "active fields cannot have retiredAt")
	}
	if definition.Lifecycle.State == LifecycleRetired {
		if definition.Lifecycle.RetiredAt == nil || !validRFC3339(*definition.Lifecycle.RetiredAt) {
			return invalid("lifecycle.retiredAt", "retired fields require an RFC3339 retiredAt")
		}
	}
	if definition.Value.Default.DefaultsVersion < 1 {
		return invalid("value.default.defaultsVersion", "defaultsVersion must be positive")
	}
	if definition.Value.Default.Source != DefaultRecommended &&
		definition.Value.Default.Source != DefaultUser {
		return invalid("value.default.source", "default source is invalid")
	}
	if !definition.Value.Default.Enabled && definition.Value.Default.Value != nil {
		return invalid("value.default.value", "disabled default must use null")
	}
	if !capability.SupportsDefault && definition.Value.Default.Enabled {
		return unsupported("value.default.enabled", "logical type does not support a default")
	}
	if !capability.SupportsRequired && definition.Value.Required {
		return unsupported("value.required", "logical type does not support required")
	}
	if !capability.SupportsUnique && definition.Constraints.Unique.Enabled {
		return unsupported("constraints.unique.enabled", "logical type does not support unique")
	}
	if definition.Constraints.Unique.BlankPolicy != BlankIgnoreMissing {
		return invalid("constraints.unique.blankPolicy", "blankPolicy must be ignoreMissing")
	}
	if err := validatePresence(definition); err != nil {
		return err
	}
	if definition.Storage.Kind != capability.Recommended.Storage.Kind {
		return invalid(
			"storage.kind",
			fmt.Sprintf("%s fields require %s storage", definition.LogicalType, capability.Recommended.Storage.Kind),
		)
	}
	if err := validateDisplay(definition, capability); err != nil {
		return err
	}
	if err := validateRange(definition); err != nil {
		return err
	}
	if definition.Constraints.Length.Min != nil && definition.Constraints.Length.Max != nil &&
		*definition.Constraints.Length.Min > *definition.Constraints.Length.Max {
		return invalid("constraints.length", "minimum cannot exceed maximum")
	}
	if definition.Constraints.Pattern.Enabled && definition.Constraints.Pattern.Value == "" {
		return invalid("constraints.pattern.value", "enabled pattern requires a value")
	}
	if err := validateTypeSpecific(definition); err != nil {
		return err
	}
	return validateDefault(definition)
}

func validateDefault(definition FieldDefinition) error {
	spec := definition.Value.Default
	if !spec.Enabled {
		return nil
	}
	if spec.Value == nil {
		if definition.LogicalType == LogicalJSON &&
			(definition.JSON.RootType == "any" ||
				definition.JSON.RootType == "null") &&
			!definition.Value.Required {
			return nil
		}
		return invalid("value.default.value", "null default is invalid for this field")
	}
	if dynamic, ok := spec.Value.(map[string]any); ok &&
		(definition.LogicalType == LogicalDate ||
			definition.LogicalType == LogicalDateTime ||
			definition.LogicalType == LogicalTime) {
		if len(dynamic) != 1 {
			return invalid(
				"value.default.value",
				"dynamic default must contain only kind",
			)
		}
		kind, _ := dynamic["kind"].(string)
		valid := (definition.LogicalType == LogicalDate && kind == "today") ||
			(definition.LogicalType == LogicalDateTime && kind == "now") ||
			(definition.LogicalType == LogicalTime && kind == "currentTime")
		if !valid {
			return invalid(
				"value.default.value.kind",
				"dynamic default does not match logical type",
			)
		}
		return nil
	}
	switch definition.LogicalType {
	case LogicalText, LogicalEditor:
		text, ok := spec.Value.(string)
		if !ok {
			return invalid("value.default.value", "text default must be text")
		}
		length := utf8.RuneCountInString(text)
		if minimum := definition.Constraints.Length.Min; minimum != nil &&
			length < *minimum {
			return invalid("value.default.value", "text default is too short")
		}
		if maximum := definition.Constraints.Length.Max; maximum != nil &&
			length > *maximum {
			return invalid("value.default.value", "text default is too long")
		}
		if definition.Storage.Options.MaxSize > 0 &&
			len([]byte(text)) > definition.Storage.Options.MaxSize {
			return invalid("value.default.value", "text default exceeds maxSize")
		}
		if definition.Constraints.Pattern.Enabled {
			pattern, err := regexp.Compile(definition.Constraints.Pattern.Value)
			if err != nil || !pattern.MatchString(text) {
				return invalid("value.default.value", "text default does not match pattern")
			}
		}
	case LogicalNumber:
		number, _, err := rangeNumber(spec.Value)
		if err != nil {
			return invalid("value.default.value", "number default must be numeric")
		}
		if definition.Storage.Options.OnlyInt && math.Trunc(number) != number {
			return invalid("value.default.value", "number default must be an integer")
		}
		minimum, hasMinimum, _ := rangeNumber(definition.Constraints.Range.Min)
		maximum, hasMaximum, _ := rangeNumber(definition.Constraints.Range.Max)
		if hasMinimum && number < minimum || hasMaximum && number > maximum {
			return invalid("value.default.value", "number default is outside range")
		}
	case LogicalBool:
		if _, ok := spec.Value.(bool); !ok {
			return invalid("value.default.value", "bool default must be boolean")
		}
	case LogicalDate, LogicalDateTime, LogicalTime:
		actual, present, err := rangeTime(
			definition.LogicalType, spec.Value,
		)
		if err != nil || !present {
			return invalid("value.default.value", "temporal default has invalid format")
		}
		minimum, hasMinimum, _ := rangeTime(
			definition.LogicalType, definition.Constraints.Range.Min,
		)
		maximum, hasMaximum, _ := rangeTime(
			definition.LogicalType, definition.Constraints.Range.Max,
		)
		if hasMinimum && actual.Before(minimum) ||
			hasMaximum && actual.After(maximum) {
			return invalid(
				"value.default.value",
				"temporal default is outside range",
			)
		}
	case LogicalEmail:
		text, ok := spec.Value.(string)
		parsed, err := mail.ParseAddress(text)
		if !ok || err != nil || parsed.Address != text {
			return invalid("value.default.value", "email default is invalid")
		}
		if !defaultDomainAllowed(
			definition,
			strings.ToLower(text[strings.LastIndex(text, "@")+1:]),
		) {
			return invalid("value.default.value", "email default domain is not allowed")
		}
	case LogicalURL:
		text, ok := spec.Value.(string)
		parsed, err := url.Parse(text)
		if !ok || err != nil || parsed.Host == "" ||
			(parsed.Scheme != "http" && parsed.Scheme != "https") {
			return invalid("value.default.value", "URL default is invalid")
		}
		if !defaultDomainAllowed(
			definition, strings.ToLower(parsed.Hostname()),
		) {
			return invalid("value.default.value", "URL default domain is not allowed")
		}
	case LogicalSelect, LogicalMultiSelect:
		values, ok := defaultStringValues(
			spec.Value, definition.LogicalType == LogicalMultiSelect,
		)
		if !ok {
			return invalid("value.default.value", "select default has invalid shape")
		}
		active := map[string]struct{}{}
		for _, option := range definition.Select.Options {
			if option.State == OptionActive {
				active[option.OptionID] = struct{}{}
			}
		}
		for _, value := range values {
			if _, exists := active[value]; !exists {
				return invalid(
					"value.default.value",
					"select default references an inactive option",
				)
			}
		}
		if len(values) < definition.Constraints.Selection.Min ||
			(definition.Constraints.Selection.Max != nil &&
				len(values) > *definition.Constraints.Selection.Max) {
			return invalid(
				"value.default.value",
				"select default violates selection bounds",
			)
		}
	case LogicalGeoPoint:
		point, ok := spec.Value.(map[string]any)
		if !ok || len(point) != 2 {
			return invalid("value.default.value", "geoPoint default must contain lat and lon")
		}
		lat, latOK, _ := rangeNumber(point["lat"])
		lon, lonOK, _ := rangeNumber(point["lon"])
		if !latOK || !lonOK || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
			return invalid("value.default.value", "geoPoint default is out of range")
		}
	case LogicalJSON:
		raw, err := json.Marshal(spec.Value)
		if err != nil || len(raw) > definition.JSON.MaxSize ||
			!jsonRootMatches(definition.JSON.RootType, spec.Value) {
			return invalid("value.default.value", "JSON default is invalid")
		}
		if len(definition.JSON.Schema) != 0 {
			if err := jsonschemavalidation.ValidateValue(definition.JSON.Schema, spec.Value); err != nil {
				return invalid(
					"value.default.value",
					"JSON default does not satisfy schema",
				)
			}
		}
	default:
		return unsupported(
			"value.default.enabled",
			"logical type does not support a default",
		)
	}
	return nil
}

func defaultDomainAllowed(definition FieldDefinition, domain string) bool {
	for _, denied := range definition.Constraints.Domains.Except {
		if strings.EqualFold(denied, domain) {
			return false
		}
	}
	if len(definition.Constraints.Domains.Only) == 0 {
		return true
	}
	for _, allowed := range definition.Constraints.Domains.Only {
		if strings.EqualFold(allowed, domain) {
			return true
		}
	}
	return false
}

func defaultStringValues(value any, multiple bool) ([]string, bool) {
	if !multiple {
		text, ok := value.(string)
		return []string{text}, ok
	}
	switch typed := value.(type) {
	case []string:
		return typed, true
	case []any:
		result := make([]string, 0, len(typed))
		for _, item := range typed {
			text, ok := item.(string)
			if !ok {
				return nil, false
			}
			result = append(result, text)
		}
		return result, true
	default:
		return nil, false
	}
}

func jsonRootMatches(root string, value any) bool {
	if value == nil {
		return root == "any" || root == "null"
	}
	switch root {
	case "any":
		return true
	case "object":
		return reflect.ValueOf(value).Kind() == reflect.Map
	case "array":
		return reflect.ValueOf(value).Kind() == reflect.Slice
	case "string":
		_, ok := value.(string)
		return ok
	case "number":
		_, _, err := rangeNumber(value)
		return err == nil
	case "boolean":
		_, ok := value.(bool)
		return ok
	default:
		return false
	}
}

var currencyCodePattern = regexp.MustCompile(`^[A-Za-z]{3}$`)

func validateDisplay(
	definition FieldDefinition,
	capability Capability,
) error {
	display := definition.Display
	allowed := display.Preset == "" || display.Preset == "plain"
	if definition.LogicalType == LogicalFormula || definition.LogicalType == LogicalLookup {
		allowed = allowed || display.Preset == "number" || display.Preset == "integer" || display.Preset == "currency" || display.Preset == "percent" || display.Preset == "unit" || display.Preset == "progress"
	}
	for _, preset := range capability.DisplayPresets {
		allowed = allowed || display.Preset == preset
	}
	if !allowed {
		return invalid("display.preset", "display preset is unsupported")
	}
	if display.Preset == "progress" {
		start, target := 0.0, 1.0
		if display.ProgressStart != nil {
			start = *display.ProgressStart
		}
		if display.ProgressTarget != nil {
			target = *display.ProgressTarget
		}
		if math.IsNaN(start) || math.IsInf(start, 0) || math.IsNaN(target) || math.IsInf(target, 0) || start >= target || math.IsInf(target-start, 0) {
			return invalid("display.progressTarget", "progress start and target must be finite and start must be less than target")
		}
		if display.PercentStorage != "ratio" {
			return invalid("display.percentStorage", "progress requires ratio storage")
		}
	} else if display.ProgressStart != nil || display.ProgressTarget != nil {
		return invalid("display.progressTarget", "progress parameters require progress preset")
	}
	if display.Preset == "rating" {
		maximum := 5
		if display.RatingMax != nil {
			maximum = *display.RatingMax
		}
		if maximum < 1 || maximum > 10 {
			return invalid("display.ratingMax", "rating maximum must be an integer between 1 and 10")
		}
		min, hasMin, _ := rangeNumber(definition.Constraints.Range.Min)
		max, hasMax, _ := rangeNumber(definition.Constraints.Range.Max)
		if !definition.Storage.Options.OnlyInt || !hasMin || !hasMax || min != 0 || max != float64(maximum) {
			return invalid("constraints.range", "rating requires explicit integer storage and range 0..ratingMax")
		}
	} else if display.RatingMax != nil {
		return invalid("display.ratingMax", "rating maximum requires rating preset")
	}
	if definition.LogicalType == LogicalDateTime || definition.LogicalType == LogicalAutoDate ||
		definition.LogicalType == LogicalLookup || (definition.Formula != nil && definition.Formula.ResultType == LogicalDateTime) {
		if display.Timezone != "system" && display.Timezone != "UTC" {
			if _, err := time.LoadLocation(display.Timezone); err != nil || display.Timezone == "" || display.Timezone == "Local" {
				return invalid("display.timezone", "display timezone must be system, UTC or an IANA timezone")
			}
		}
	}
	if display.Preset == "currency" && !currencyCodePattern.MatchString(display.Currency) {
		return invalid("display.currency", "currency must contain exactly three ASCII letters")
	}
	if display.Kind != capability.Recommended.Display.Kind {
		return invalid("display.kind", "display kind does not match logical type")
	}
	if display.DisplayScale < 0 || display.DisplayScale > 15 {
		return invalid("display.displayScale", "display scale must be between 0 and 15")
	}
	if display.ScaleMode != "max" && display.ScaleMode != "fixed" {
		return invalid("display.scaleMode", "scale mode must be max or fixed")
	}
	if display.PercentStorage != "ratio" && display.PercentStorage != "percent" {
		return invalid(
			"display.percentStorage",
			"percent storage must be ratio or percent",
		)
	}
	switch display.Precision {
	case "exact", "day", "minute", "second", "millisecond":
	default:
		return invalid("display.precision", "display precision is invalid")
	}
	if definition.LogicalType != LogicalJSON && display.Indent != 0 {
		return invalid("display.indent", "indent is only supported for JSON")
	}
	return nil
}

func validateRange(definition FieldDefinition) error {
	minimum := definition.Constraints.Range.Min
	maximum := definition.Constraints.Range.Max
	switch definition.LogicalType {
	case LogicalNumber:
		min, hasMin, err := rangeNumber(minimum)
		if err != nil {
			return invalid("constraints.range.min", "number range minimum must be numeric")
		}
		max, hasMax, err := rangeNumber(maximum)
		if err != nil {
			return invalid("constraints.range.max", "number range maximum must be numeric")
		}
		if hasMin && hasMax && min > max {
			return invalid("constraints.range", "minimum cannot exceed maximum")
		}
	case LogicalDate, LogicalDateTime, LogicalTime:
		min, hasMin, err := rangeTime(definition.LogicalType, minimum)
		if err != nil {
			return invalid(
				"constraints.range.min",
				"temporal range minimum has an invalid format",
			)
		}
		max, hasMax, err := rangeTime(definition.LogicalType, maximum)
		if err != nil {
			return invalid(
				"constraints.range.max",
				"temporal range maximum has an invalid format",
			)
		}
		if hasMin && hasMax && min.After(max) {
			return invalid("constraints.range", "minimum cannot exceed maximum")
		}
	default:
		if minimum != nil || maximum != nil {
			return invalid(
				"constraints.range",
				"range is not supported for this logical type",
			)
		}
	}
	return nil
}

func rangeNumber(value any) (float64, bool, error) {
	if value == nil {
		return 0, false, nil
	}
	switch typed := value.(type) {
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) {
			return 0, false, errors.New("non-finite number")
		}
		return typed, true, nil
	case float32:
		return float64(typed), true, nil
	case int:
		return float64(typed), true, nil
	case int64:
		return float64(typed), true, nil
	case json.Number:
		parsed, err := typed.Float64()
		return parsed, err == nil, err
	case *float64:
		if typed == nil {
			return 0, false, nil
		}
		return rangeNumber(*typed)
	default:
		return 0, false, errors.New("not a number")
	}
}

func rangeTime(
	logicalType LogicalType,
	value any,
) (time.Time, bool, error) {
	if value == nil {
		return time.Time{}, false, nil
	}
	text, ok := value.(string)
	if !ok {
		if pointer, pointerOK := value.(*string); pointerOK && pointer != nil {
			text, ok = *pointer, true
		}
	}
	if !ok {
		return time.Time{}, false, errors.New("not temporal text")
	}
	var parsed time.Time
	var err error
	switch logicalType {
	case LogicalDate:
		parsed, err = time.Parse("2006-01-02", text)
	case LogicalDateTime:
		parsed, err = time.Parse(time.RFC3339Nano, text)
	case LogicalTime:
		for _, layout := range []string{"15:04", "15:04:05", "15:04:05.000"} {
			if parsed, err = time.Parse(layout, text); err == nil {
				break
			}
		}
	}
	return parsed, true, err
}

func validatePresence(definition FieldDefinition) error {
	needs := presenceTypes[definition.LogicalType]
	presence := definition.Value.Presence
	if needs {
		if presence.Mode != PresenceCompanion {
			return invalid("value.presence.mode", "logical type requires companion presence")
		}
		if !providerFieldIDPattern.MatchString(presence.ProviderFieldID) {
			return invalid("value.presence.providerFieldId", "companion providerFieldId is invalid")
		}
		expected := "__vt_has_" + definition.Identity.PhysicalName
		if presence.PhysicalName != expected {
			return invalid("value.presence.physicalName", "companion physicalName must be "+expected)
		}
		return nil
	}
	expectedMode := PresenceNative
	if definition.LogicalType == LogicalAutoDate ||
		definition.LogicalType == LogicalFormula ||
		definition.LogicalType == LogicalLookup {
		expectedMode = PresenceComputed
	}
	if presence.Mode != expectedMode {
		return invalid("value.presence.mode", "logical type has an invalid presence mode")
	}
	if presence.ProviderFieldID != "" || presence.PhysicalName != "" {
		return invalid("value.presence", "non-companion presence cannot declare provider identity")
	}
	return nil
}

func validateTypeSpecific(definition FieldDefinition) error {
	if definition.Select != nil &&
		definition.LogicalType != LogicalSelect &&
		definition.LogicalType != LogicalMultiSelect {
		return invalid("select", "select settings are not allowed for this logical type")
	}
	if definition.Relation != nil && definition.LogicalType != LogicalRelation {
		return invalid("relation", "relation settings are not allowed for this logical type")
	}
	if definition.File != nil && definition.LogicalType != LogicalFile {
		return invalid("file", "file settings are not allowed for this logical type")
	}
	if definition.JSON != nil && definition.LogicalType != LogicalJSON {
		return invalid("json", "JSON settings are not allowed for this logical type")
	}
	if definition.AutoNumber != nil && definition.LogicalType != LogicalAutoNumber {
		return invalid("autoNumber", "autoNumber settings are not allowed for this logical type")
	}
	if definition.AutoDate != nil && definition.LogicalType != LogicalAutoDate {
		return invalid("autoDate", "autoDate settings are not allowed for this logical type")
	}
	if definition.Formula != nil && definition.LogicalType != LogicalFormula {
		return invalid("formula", "formula settings are not allowed for this logical type")
	}
	if definition.Lookup != nil && definition.LogicalType != LogicalLookup {
		return invalid("lookup", "lookup settings are not allowed for this logical type")
	}
	switch definition.LogicalType {
	case LogicalSelect, LogicalMultiSelect:
		if definition.Select == nil || len(definition.Select.Options) == 0 {
			return invalid("select.options", "select fields require at least one option")
		}
		seen := map[string]struct{}{}
		for index, option := range definition.Select.Options {
			path := fmt.Sprintf("select.options[%d]", index)
			if !optionIDPattern.MatchString(option.OptionID) {
				return invalid(path+".optionId", "optionId must be opaque and stable")
			}
			if _, duplicate := seen[option.OptionID]; duplicate {
				return invalid(path+".optionId", "optionId must be unique")
			}
			seen[option.OptionID] = struct{}{}
			if strings.TrimSpace(option.Label) == "" {
				return invalid(path+".label", "option label is required")
			}
			if option.State != OptionActive && option.State != OptionRetired {
				return invalid(path+".state", "option state is invalid")
			}
		}
		if definition.LogicalType == LogicalSelect {
			if definition.Constraints.Selection.Max == nil ||
				*definition.Constraints.Selection.Max != 1 {
				return invalid("constraints.selection.max", "single select max must be 1")
			}
		}
	case LogicalRelation:
		if definition.Relation == nil || definition.Relation.TargetTableID == "" {
			return invalid("relation.targetTableId", "relation target table is required")
		}
		if definition.Relation.DisplayField == "" {
			return invalid(
				"relation.displayFieldId",
				"relation display field is required",
			)
		}
		if definition.Relation.Cardinality != "one" && definition.Relation.Cardinality != "many" {
			return invalid("relation.cardinality", "relation cardinality must be one or many")
		}
		if (definition.Relation.PairID == "") !=
			(definition.Relation.ReciprocalFieldID == "") {
			return invalid(
				"relation.pairId",
				"relation pair identity and reciprocal field must be configured together",
			)
		}
		switch definition.Relation.DeletePolicy {
		case "setNull", "restrict", "cascade":
		default:
			return invalid("relation.deletePolicy", "relation delete policy is invalid")
		}
	case LogicalFile:
		if definition.File == nil || definition.File.MaxFiles < 1 ||
			definition.File.MaxBytesPerFile < 1 {
			return invalid("file", "file limits must be positive")
		}
	case LogicalJSON:
		if definition.JSON == nil || definition.JSON.MaxSize < 1 {
			return invalid("json", "JSON settings are required")
		}
		switch definition.JSON.RootType {
		case "any", "object", "array", "string", "number", "boolean", "null":
		default:
			return invalid("json.rootType", "JSON root type is invalid")
		}
		if definition.Display.Indent != 2 && definition.Display.Indent != 4 {
			return invalid("display.indent", "JSON indent must be 2 or 4")
		}
	case LogicalAutoNumber:
		if err := ValidateAutoNumberSpec(definition.AutoNumber); err != nil {
			return err
		}
		recommended, _ := RecommendedDefaults(LogicalAutoNumber)
		if !reflect.DeepEqual(definition.Constraints, recommended.Constraints) ||
			!reflect.DeepEqual(definition.Storage, recommended.Storage) {
			return unsupported("autoNumber", "autoNumber storage and constraints are system-owned")
		}
	case LogicalAutoDate:
		if definition.AutoDate == nil ||
			(definition.AutoDate.Role != "createdAt" && definition.AutoDate.Role != "updatedAt") {
			return invalid("autoDate.role", "autoDate role must be createdAt or updatedAt")
		}
	case LogicalFormula:
		if definition.Formula == nil || strings.TrimSpace(definition.Formula.Source) == "" {
			return invalid("formula.source", "formula source is required")
		}
		if definition.Formula.Language != "cel-v1" && definition.Formula.Language != "cel-v2" {
			return invalid("formula.language", "formula language must be cel-v1 or cel-v2")
		}
		if element := definition.Formula.ResultElementType; element != "" {
			if definition.Formula.Language != "cel-v2" || definition.Formula.ResultType != LogicalJSON {
				return invalid("formula.resultElementType", "typed lists require cel-v2 JSON results")
			}
			if element != LogicalNumber && element != LogicalBool && element != LogicalText && element != LogicalDateTime {
				return invalid("formula.resultElementType", "list element type is invalid")
			}
		} else if definition.Formula.Language == "cel-v2" && definition.Formula.ResultType == LogicalJSON {
			return invalid("formula.resultElementType", "collection result element type is required")
		}
		if !validComputedResultType(definition.Formula.ResultType, true) {
			return invalid("formula.resultType", "formula result type is invalid")
		}
	case LogicalLookup:
		if definition.Lookup == nil || definition.Lookup.TargetFieldID == "" ||
			(len(definition.Lookup.Path) == 0 && definition.Lookup.Condition == nil) {
			return &ProductError{Code: "lookup.path.invalid", Path: "lookup", Message: "lookup requires a relation path and a target field"}
		}
		if err := ValidateLookupConditionShape(*definition.Lookup); err != nil {
			return err
		}
		if len(definition.Lookup.Path) > MaxLookupPathDepth {
			return &ProductError{Code: "lookup.path.depth_limit", Path: "lookup.path", Message: "lookup supports at most eight relation path steps"}
		}
		for index, step := range definition.Lookup.Path {
			if step.RelationFieldID == "" {
				return &ProductError{
					Code:    "lookup.path.invalid",
					Path:    fmt.Sprintf("lookup.path[%d].relationFieldId", index),
					Message: "lookup relation field is required",
				}
			}
		}
	}
	return nil
}

func validComputedResultType(logicalType LogicalType, formula bool) bool {
	switch logicalType {
	case LogicalText, LogicalNumber, LogicalBool, LogicalDate,
		LogicalDateTime, LogicalTime, LogicalJSON:
		return true
	case LogicalEmail, LogicalURL:
		return formula
	default:
		return false
	}
}

func invalid(path, message string) *ProductError {
	return &ProductError{Code: "field.contract.invalid", Path: path, Message: message}
}

func unsupported(path, message string) *ProductError {
	return &ProductError{Code: "field.capability.unsupported", Path: path, Message: message}
}
