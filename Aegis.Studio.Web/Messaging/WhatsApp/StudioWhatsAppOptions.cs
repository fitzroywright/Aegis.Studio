using System.Text.RegularExpressions;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

public sealed record StudioWhatsAppOptions
{
    public bool Enabled { get; init; }
    public string GraphApiVersion { get; init; } = "v23.0";
    public string PhoneNumberId { get; init; } = "";
    public string MessagingAccountId { get; init; } = "";
    public string[] AllowedParticipants { get; init; } = [];
    public string AccessTokenSecretName { get; init; } = "messaging/whatsapp/access-token";
    public string AppSecretName { get; init; } = "messaging/whatsapp/app-secret";
    public string VerifyTokenSecretName { get; init; } = "messaging/whatsapp/verify-token";
    public string DefaultWorkspace { get; init; } = "Front Desk";
    public WhatsAppTemplate[] Templates { get; init; } = [];

    internal string Scope => $"Meta:{MessagingAccountId}:{PhoneNumberId}";

    internal bool Allows(string number) => Enabled &&
        (AllowedParticipants.Length == 0 || AllowedParticipants.Contains(number, StringComparer.Ordinal));

    public static StudioWhatsAppOptions Load(IConfiguration configuration)
    {
        var section = configuration.GetSection("Messaging:WhatsApp");
        var settings = section.Get<StudioWhatsAppOptions>() ?? new();
        if (!settings.Enabled || string.Equals(section["Mode"], "Disabled", StringComparison.OrdinalIgnoreCase))
            return new();
        // Preserve recipient restrictions from earlier Studio configuration files.
        if (!section.GetSection(nameof(AllowedParticipants)).Exists() &&
            section.GetSection("TestParticipants").Get<string[]>() is { Length: > 0 } previous)
            settings = settings with { AllowedParticipants = previous };

        if (!IsMetaId(settings.PhoneNumberId) || !IsMetaId(settings.MessagingAccountId) ||
            !Regex.IsMatch(settings.GraphApiVersion, @"\Av[0-9]+\.[0-9]+\z") ||
            settings.AllowedParticipants.Any(number => Normalize(number) != number) ||
            settings.Templates.Any(t => string.IsNullOrWhiteSpace(t.Name) || string.IsNullOrWhiteSpace(t.Language) || t.BodyParameters is < 0 or > 20) ||
            settings.Templates.DistinctBy(t => (t.Name, t.Language)).Count() != settings.Templates.Length)
            throw new InvalidOperationException("Configure valid Meta sender and Messaging account IDs, a Graph API version, and any recipient restrictions and templates.");
        return settings;
    }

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

// List only templates already approved for the configured Meta account.
public sealed record WhatsAppTemplate(string Name, string Language, int BodyParameters = 0);
internal sealed class WhatsAppDispatchException(string code) : InvalidOperationException(code);
