using System.Text.RegularExpressions;
using Common.Messaging.Channels.WhatsApp;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

public sealed record StudioWhatsAppOptions
{
    public string GraphApiVersion { get; init; } = "v23.0";
    public string PhoneNumberId { get; init; } = "";
    public string MessagingAccountId { get; init; } = "";
    public string DisplayName { get; init; } = "";
    public string[] AllowedParticipants { get; init; } = [];
    public string AccessTokenSecretName { get; init; } = "messaging/whatsapp/access-token";
    public string DefaultWorkspace { get; init; } = "Unassigned";
    public WhatsAppTemplate[] Templates { get; init; } = [];

    internal WhatsAppMessageOptions TransportOptions() => new()
    {
        Enabled = true,
        PhoneNumberId = PhoneNumberId,
        GraphApiVersion = GraphApiVersion,
        AccessTokenSecretName = AccessTokenSecretName
    };

    internal string Label => string.IsNullOrWhiteSpace(DisplayName) ? PhoneNumberId : DisplayName;
    internal bool IsSimulation { get; init; }
    internal string Scope => IsSimulation ? "Simulation:WhatsApp" : $"Meta:{MessagingAccountId}:{PhoneNumberId}";

    internal bool Allows(string number) =>
        AllowedParticipants.Length == 0 || AllowedParticipants.Contains(number, StringComparer.Ordinal);

    internal static bool IsMetaId(string? value) => value is { Length: > 0 and <= 32 } && value.All(char.IsAsciiDigit);

    internal static string? Normalize(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var phone = value.Trim();
        if (phone.Any(c => !char.IsAsciiDigit(c) && c is not ('+' or ' ' or '(' or ')' or '-' or '.')) || phone.AsSpan(1).Contains('+'))
            return null;
        var digits = string.Concat(phone.Where(char.IsAsciiDigit));
        if (phone.StartsWith("00", StringComparison.Ordinal)) digits = digits[2..];
        else if (phone[0] != '+' && digits.Length == 10 && (digits.StartsWith("876", StringComparison.Ordinal) || digits.StartsWith("658", StringComparison.Ordinal)))
            digits = "1" + digits;
        return digits.Length is >= 7 and <= 15 && digits[0] != '0' ? "+" + digits : null;
    }

    internal WhatsAppTemplate? ApprovedTemplate(string? name, string? language) =>
        Templates.SingleOrDefault(t => t.Name == name && t.Language == language);
}

internal sealed class StudioWhatsAppSettings(IReadOnlyList<StudioWhatsAppOptions> senders,
    string appSecretName = "messaging/whatsapp/app-secret", string verifyTokenSecretName = "messaging/whatsapp/verify-token")
{
    internal IReadOnlyList<StudioWhatsAppOptions> Senders { get; } = senders;
    internal bool Enabled => Senders.Count > 0;
    internal bool RealEnabled => Senders.Any(sender => !sender.IsSimulation);
    internal StudioWhatsAppOptions? Simulator => Senders.FirstOrDefault(sender => sender.IsSimulation);
    internal string AppSecretName { get; } = appSecretName;
    internal string VerifyTokenSecretName { get; } = verifyTokenSecretName;
    internal string[] Scopes { get; } = senders.Select(sender => sender.Scope).ToArray();

    internal StudioWhatsAppOptions? ByScope(string? scope) => Senders.FirstOrDefault(sender => sender.Scope == scope);

    internal StudioWhatsAppOptions? ForWebhook(string? accountId, string? phoneNumberId) =>
        Senders.FirstOrDefault(sender => !sender.IsSimulation && sender.MessagingAccountId == accountId && sender.PhoneNumberId == phoneNumberId);

    internal static StudioWhatsAppSettings Load(IConfiguration configuration, IHostEnvironment? environment = null)
    {
        var section = configuration.GetSection("Messaging:WhatsApp");
        string? mode = section["Mode"];
        if (string.Equals(mode, "Disabled", StringComparison.OrdinalIgnoreCase)) return new([]);
        bool simulationOnly = string.Equals(mode, "Simulation", StringComparison.OrdinalIgnoreCase);
        bool simulation = (simulationOnly || section.GetValue<bool>("Simulator:Enabled")) &&
            (environment?.IsDevelopment() == true ||
             environment?.IsEnvironment("Demo") == true && section.GetValue<bool>("Simulator:AllowInDemo"));
        StudioWhatsAppOptions[] simulated = simulation ? [StudioWhatsAppSimulator.Sender] : [];
        if (simulationOnly || !section.GetValue<bool>("Enabled")) return new(simulated);

        var legacy = section.Get<StudioWhatsAppOptions>() ?? new();
        legacy = legacy with { AllowedParticipants = Participants(section) ?? [] };
        var senderSections = section.GetSection("Senders").GetChildren().ToArray();
        StudioWhatsAppOptions[] configured = senderSections.Length == 0
            ? [legacy]
            : senderSections.Select(sender => ReadSender(sender, legacy)).ToArray();
        if (configured.Any(sender => !Valid(sender)) ||
            configured.DistinctBy(sender => sender.PhoneNumberId).Count() != configured.Length)
            throw new InvalidOperationException("Configure unique Meta phone number IDs, valid Messaging account IDs and Graph API versions, and any recipient restrictions and templates.");

        string defaultId = section["DefaultPhoneNumberId"] ?? configured[0].PhoneNumberId;
        if (!configured.Any(sender => sender.PhoneNumberId == defaultId))
            throw new InvalidOperationException("Configure the default WhatsApp phone number ID as one of the available senders.");

        return new(configured.OrderByDescending(sender => sender.PhoneNumberId == defaultId).Concat(simulated).ToArray(),
            section["AppSecretName"] ?? "messaging/whatsapp/app-secret",
            section["VerifyTokenSecretName"] ?? "messaging/whatsapp/verify-token");
    }

    private static StudioWhatsAppOptions ReadSender(IConfigurationSection section, StudioWhatsAppOptions defaults)
    {
        var sender = section.Get<StudioWhatsAppOptions>() ?? new();
        return sender with
        {
            GraphApiVersion = section[nameof(sender.GraphApiVersion)] ?? defaults.GraphApiVersion,
            AccessTokenSecretName = section[nameof(sender.AccessTokenSecretName)] ?? defaults.AccessTokenSecretName,
            DefaultWorkspace = section[nameof(sender.DefaultWorkspace)] ?? defaults.DefaultWorkspace,
            AllowedParticipants = Participants(section) ?? defaults.AllowedParticipants
        };
    }

    private static string[]? Participants(IConfigurationSection section) =>
        section.GetSection(nameof(StudioWhatsAppOptions.AllowedParticipants)).Get<string[]>() ??
        section.GetSection("TestParticipants").Get<string[]>();

    private static bool Valid(StudioWhatsAppOptions sender) =>
        StudioWhatsAppOptions.IsMetaId(sender.PhoneNumberId) && StudioWhatsAppOptions.IsMetaId(sender.MessagingAccountId) &&
        Regex.IsMatch(sender.GraphApiVersion, @"\Av[0-9]+\.[0-9]+\z") &&
        !string.IsNullOrWhiteSpace(sender.AccessTokenSecretName) &&
        sender.AllowedParticipants.All(number => StudioWhatsAppOptions.Normalize(number) == number) &&
        sender.Templates.All(t => !string.IsNullOrWhiteSpace(t.Name) && !string.IsNullOrWhiteSpace(t.Language) && t.BodyParameters is >= 0 and <= 20 &&
            (t.Category is "utility" or "marketing" or "authentication" or "unspecified") &&
            (t.HeaderType is null or "image" or "video" or "document")) &&
        sender.Templates.DistinctBy(t => (t.Name, t.Language)).Count() == sender.Templates.Length;
}

// List only templates already approved for the configured Meta account.
public sealed record WhatsAppTemplate(string Name, string Language, int BodyParameters = 0,
    string Category = "unspecified", string? HeaderType = null);
internal sealed class WhatsAppDispatchException(string code) : InvalidOperationException(code);
