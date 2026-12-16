using System.Text.Json;
using System.Text.RegularExpressions;
using VibeTable.Contracts.Generated;

namespace VibeTable.Desktop.Services;

internal static partial class MaterialGroupPayloadContract
{
    internal static bool IsValidPage(JsonElement payload) =>
        Read<MaterialGroupByDocumentRequest>(payload) is { } request
        && Uuid().IsMatch(request.DocumentId)
        && request.Offset is >= 0 and <= int.MaxValue
        && request.Limit is >= 1 and <= 100;

    internal static bool IsValidDelete(JsonElement payload) =>
        Read<MaterialGroupDeleteRequest>(payload) is { } request
        && Uuid().IsMatch(request.GroupId)
        && !string.IsNullOrWhiteSpace(request.ExpectedRevision)
        && !string.IsNullOrWhiteSpace(request.IdempotencyKey);

    internal static bool IsValidCommit(JsonElement payload)
    {
        MaterialGroupCommitRequest? request = Read<MaterialGroupCommitRequest>(payload);
        if (request is null || string.IsNullOrWhiteSpace(request.IdempotencyKey))
            return false;

        MaterialGroup group = request.Group;
        if (group.ContractVersion != "1.0" || !Uuid().IsMatch(group.GroupId)
            || string.IsNullOrWhiteSpace(group.Title) || group.Title.EnumerateRunes().Count() > 120
            || group.Members.Count is < 1 or > 32)
            return false;

        var identities = new HashSet<(string DocumentId, string RevisionId)>();
        bool hasRepresentative = false;
        bool hasOtherSignedMember = false;
        foreach (MaterialMember member in group.Members)
        {
            if (member is null || !Uuid().IsMatch(member.DocumentId) || !Uuid().IsMatch(member.RevisionId)
                || !identities.Add((member.DocumentId, member.RevisionId))
                || member.Purpose is not ("draft" or "publication" or "signed" or "supporting"))
                return false;
            if (member.Representative)
            {
                if (hasRepresentative) return false;
                hasRepresentative = true;
            }
            else if (member.Purpose == "signed")
            {
                hasOtherSignedMember = true;
            }
        }
        return group.PairConfirmed == (hasRepresentative && hasOtherSignedMember);
    }

    private static T? Read<T>(JsonElement payload) where T : class
    {
        try
        {
            return payload.Deserialize<T>(JsonSerializerOptions.Strict);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    [GeneratedRegex(@"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z")]
    private static partial Regex Uuid();
}
