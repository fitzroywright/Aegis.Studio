using System.Text.RegularExpressions;
using Aegis.Studio.Application.EmailRouting;
using MimeKit;

namespace Aegis.Studio.Web.Email;

public enum SystemMessageSubtype { DeliveryFailure, AutomaticReply, Verification, SecurityAlert, Notification }

public sealed record SystemMessageClassification(SystemMessageSubtype Subtype, string Provider, string? ErrorCode,
    string[] AffectedRecipients, string ProbableCause, string RecommendedAction, string? OriginalSubject = null)
{
    public bool Actionable => Subtype is SystemMessageSubtype.DeliveryFailure or SystemMessageSubtype.SecurityAlert or SystemMessageSubtype.Notification;
}

public static partial class SystemMessageClassifier
{
    public static SystemMessageClassification? Classify(InboundEmail email, SystemMessageSubtype? correction = null)
    {
        var header = (string name) => StudioEmailRouting.Header(email, name);
        string subject = email.Subject.Trim();
        string sender = StudioEmailRouting.NormalizeAddress(email.FromAddress);
        string local = sender.Split('@')[0];
        string provider = sender.Split('@').LastOrDefault() ?? "";
        string body = email.Body;
        string contentType = header("Content-Type");
        string auto = header("Auto-Submitted");
        bool daemon = local is "postmaster" or "mailer-daemon" || ExchangeDeliveryDiagnostics.IsSender(local);
        bool verification = Matches(subject, @"\b(verification code|security code|confirmation code|sign[- ]in code|login code|one[- ]time (?:pass(?:word|code)|code)|verify (?:your|this) (?:e-?mail|account|identity)|confirm your e-?mail)\b");
        bool security = Matches(subject, @"^(?:security alert|critical security alert|unusual (?:sign[- ]in|login) activity|new (?:sign[- ]in|login)|password (?:changed|reset request))\b");
        bool notification = Matches(subject, @"^(?:system (?:alert|notification)|automated notification|service notification)\b");
        bool automated = auto.StartsWith("auto-", StringComparison.OrdinalIgnoreCase)
            || Matches(local, @"^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|alerts?)(?:[+.\-_].*)?$")
            || Matches(header("Precedence"), @"^auto_reply$");
        bool reply = Matches(subject, @"^(?:re|fw|fwd)\s*:");
        bool delivery = Matches(contentType, @"report-type\s*=\s*[""']?delivery-status") || daemon
            || Matches(subject, @"^(?:undeliverable|undelivered mail|mail delivery (?:failed|failure|subsystem)|delivery (?:status notification|failure|has failed)|failure notice|returned mail)\b")
            || (Matches(body, @"(?m)^\s*(?:Final|Original)-Recipient:") && Matches(body, @"(?m)^\s*Action:\s*(?:failed|delayed)"));
        SystemMessageSubtype? subtype = correction ?? (delivery ? SystemMessageSubtype.DeliveryFailure
            : Matches(auto, "^auto-replied") || header("X-Autoreply").Length > 0 || header("X-Autorespond").Length > 0
                || Matches(subject, @"^(?:automatic reply|auto(?:matic)?[- ]reply|out of (?:the )?office|autoreply)\b") ? SystemMessageSubtype.AutomaticReply
            : verification && (automated || !reply) ? SystemMessageSubtype.Verification
            : security ? SystemMessageSubtype.SecurityAlert
            : automated || notification ? SystemMessageSubtype.Notification : (SystemMessageSubtype?)null);
        return subtype switch
        {
            SystemMessageSubtype.DeliveryFailure => DescribeFailure(email, ExchangeDeliveryDiagnostics.IsSender(local) ? ExchangeDeliveryDiagnostics.Provider : provider),
            SystemMessageSubtype.AutomaticReply => new(subtype.Value, provider, null, [], "The recipient’s mailbox sent an automatic response.", "Review the original in Unified Inbox if a follow-up is needed."),
            SystemMessageSubtype.Verification => new(subtype.Value, provider, null, [], "A service requested verification.", "Open Unified Inbox if you initiated the request. Keep codes and links private."),
            SystemMessageSubtype.SecurityAlert => new(subtype.Value, provider, null, [], "A service reported an account or security event.", "Open the service directly and check its security activity."),
            SystemMessageSubtype.Notification => new(subtype.Value, provider, null, [], "An automated service sent a notification.", "Review the original in Unified Inbox and follow up if needed."),
            _ => null
        };
    }

    private static SystemMessageClassification DescribeFailure(InboundEmail email, string provider)
    {
        var archive = email.FileAttachments.FirstOrDefault(a => a.IsOriginalMessage);
        string mimeDiagnostics = "";
        string? originalSubject = null;
        if (archive is not null)
        {
            using var stream = new MemoryStream(archive.Content);
            try
            {
                var mime = MimeMessage.Load(stream);
                mimeDiagnostics = string.Join("\n", mime.BodyParts.OfType<MessageDeliveryStatus>()
                    .SelectMany(part => part.StatusGroups).SelectMany(group => group)
                    .Select(field => $"{field.Field}: {field.Value}"));
                originalSubject = mime.BodyParts.OfType<MessagePart>().FirstOrDefault()?.Message?.Subject;
            }
            catch (FormatException)
            {
                // The stored archive remains available even if its MIME diagnostics are malformed.
            }
        }
        string body = mimeDiagnostics + "\n" + email.Body;
        // Ignore quoted correspondence following the delivery report.
        string report = Regex.Split(body, @"(?im)^[ \t]*(?:original message headers:|-----original message-----)")[0];
        string diagnostic = email.Subject + "\n" + report;
        var enhanced = Regex.Match(diagnostic, @"(?<![\w.])[245]\.\d{1,3}\.\d{1,3}(?![\w.])");
        var smtp = Regex.Match(diagnostic, @"(?i)(?:\b(?:SMTP(?: error)?(?: code)?|status|remote server returned)\s*[:=]?\s*['""]?|\b)([45]\d{2})(?=[ -][245]\.\d|[ -](?:requested|mailbox|user|relay|recipient|service|access|delivery|[45]\d\d)\b)");
        if (!smtp.Success) smtp = Regex.Match(diagnostic, @"(?im)^(?:\s*Diagnostic-Code:\s*smtp;\s*)?\s*([45]\d{2})\b");
        if (!smtp.Success) smtp = Regex.Match(diagnostic, @"(?i)\b(?:SMTP(?: error)?(?: code)?|remote server returned)\s*[:=]?\s*['""]?([45]\d{2})\b");
        string? code = enhanced.Success ? (smtp.Success ? smtp.Groups[1].Value + " " : "") + enhanced.Value : smtp.Success ? smtp.Groups[1].Value : null;
        string labels = string.Join("\n", Regex.Matches(report, @"(?im)^[ \t]*(?:(?:Final|Original)-Recipient|X-Failed-Recipients|Recipient):[ \t]*([^\r\n]+)")
            .Select(match => match.Groups[1].Value));
        var recipients = Address().Matches(StudioEmailRouting.Header(email,"X-Failed-Recipients") + "\n" + labels)
            .Select(match => match.Value).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (recipients.Length == 0)
        {
            string block = Regex.Split(report, @"(?im)^\s*diagnostic information for administrators:")[0];
            recipients = Address().Matches(block).Select(match => match.Value).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        }
        var (exchange, cause, action) = ExchangeDeliveryDiagnostics.Describe(diagnostic);
        if (cause is null)
        {
            (cause, action) = enhanced.Value switch
            {
                "5.1.1" or "5.1.0" => ("The recipient address could not be found.", "Confirm the current recipient address before resending."),
                "5.2.2" or "4.2.2" => ("The recipient mailbox may be full.", "Ask the recipient to free space or provide another address before resending."),
                _ when code?.StartsWith('4') == true => ("The mail server reported a temporary delivery problem.", "Check whether the sender’s server is retrying and confirm delivery before resending."),
                _ => ("A mail server reported a delivery failure.", "Check the recipient and review the server diagnostics before resending.")
            };
        }
        if (originalSubject is null)
        {
            var embedded = Regex.Match(email.Body, @"(?ims)^\s*(?:original message headers:|-----original message-----)\s*.*?^Subject:[ \t]*([^\r\n]+)");
            if (embedded.Success) originalSubject = embedded.Groups[1].Value.Trim();
        }
        return new(SystemMessageSubtype.DeliveryFailure, exchange ? ExchangeDeliveryDiagnostics.Provider : provider, code, recipients, cause, action!, originalSubject);
    }

    internal static bool Matches(string value, string pattern) => Regex.IsMatch(value, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    [GeneratedRegex(@"[A-Z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Address();
}

internal static class ExchangeDeliveryDiagnostics
{
    internal const string Provider = "Microsoft Exchange";
    internal static bool IsSender(string senderLocalPart) => senderLocalPart.StartsWith("microsoftexchange", StringComparison.Ordinal);
    internal static (bool Recognized, string? Cause, string? Action) Describe(string report)
    {
        if (SystemMessageClassifier.Matches(report, @"\bIMCEAEX-|RESOLVER\.ADR\.ExRecipNotFound"))
            return (true, "A stale Exchange address points to a mailbox that may have moved or changed.",
                "Remove the cached recipient, select their current SMTP address, and retry. Ask the mail administrator to review the X500 alias if needed.");
        bool exchange = SystemMessageClassifier.Matches(report, @"\bMicrosoft (?:Exchange|365)\b|\b(?:outlook\.com|onmicrosoft\.com|RESOLVER\.|STOREDRV\.)|\b5\.7\.520\b|\bAS\(7555\)");
        if (SystemMessageClassifier.Matches(report, @"forward(?:ing|ed)?\s+(?:rule|loop)|automatic forwarding|external forwarding|5\.7\.520|AS\(7555\)|5\.4\.6|5\.4\.14"))
            return (exchange, "A forwarding rule may target an invalid address, create a loop, or be blocked by policy.",
                "Review the mailbox forwarding rule, confirm its destination, and ask the mail administrator to check forwarding policy.");
        return (exchange, null, null);
    }
}
