using System.Globalization;
using SkiaSharp;

namespace Aegis.Studio.Web.FrontDesk;

public static class QuotationPdf
{
    public static byte[] Render(QuotationDocument quote, string webRoot)
    {
        using var output = new MemoryStream();
        using var document = SKDocument.CreatePdf(output);
        using var fontStream = typeof(QuotationPdf).Assembly.GetManifestResourceStream("Studio.Quotation.Inter-Regular.ttf")
            ?? throw new InvalidOperationException("The quotation PDF font is missing.");
        using var typeface = SKTypeface.FromStream(fontStream)
            ?? throw new InvalidOperationException("The quotation PDF font could not be loaded.");
        using var font = new SKFont(typeface, 11) { LinearMetrics = true, Subpixel = true };
        using var paint = new SKPaint { IsAntialias = true };

        var layout = new Layout(document, font, paint, quote);
        layout.BeginPage();
        layout.Header(webRoot);
        layout.Items();
        layout.Totals();
        layout.Section("Customer notes", quote.Content.CustomerNotes);
        layout.Section("Terms and conditions", quote.Content.Terms);
        layout.Section("Instructions", quote.Template.Instructions);
        layout.Section(null, quote.Template.Footer);
        document.EndPage();
        document.Close();
        return output.ToArray();
    }

    private sealed class Layout(SKDocument document, SKFont font, SKPaint paint, QuotationDocument quote)
    {
        private const float PageWidth = 595;
        private const float PageHeight = 842;
        private const float Left = 42;
        private const float Right = PageWidth - Left;
        private const float Width = Right - Left;
        private const float Bottom = 779;
        private static readonly SKColor Ink = new(24, 41, 58);
        private static readonly SKColor Muted = new(76, 94, 110);
        private static readonly SKColor Accent = new(25, 67, 103);
        private static readonly SKColor Tint = new(239, 245, 250);
        private static readonly SKColor Rule = new(208, 220, 230);
        private static readonly SKColor White = new(255, 255, 255);
        private static readonly (string Header, float Right, float Width)[] AmountColumns =
            [("Qty", 278, 30), ("Unit price", 345, 60), ("Discount", 410, 58), ("Tax", 471, 54), ("Total", 543, 65)];

        private SKCanvas canvas = null!;
        private int page;
        private float y;

        public void BeginPage()
        {
            if (page > 0) document.EndPage();
            canvas = document.BeginPage(PageWidth, PageHeight);
            page++;
            Fill(Left, 36, Width, 3, Accent);
            Fill(Left, 797, Width, 1, Rule);
            Text(quote.Reference, Left, 813, 9, Muted, maxWidth: Width - 80);
            Text($"Page {page}", Right, 813, 9, Muted, rightAligned: true);
            y = 57;
            if (page == 1) return;

            Text(quote.Template.Heading, Left, 59, 10, Accent, maxWidth: Width - 155, bold: true);
            Text(quote.Reference, Right, 59, 10, Muted, rightAligned: true, maxWidth: 145);
            y = 77;
        }

        public void Header(string webRoot)
        {
            string? logo = quote.Template.LogoUrl is { Length: > 0 } logoUrl
                ? Path.Combine(webRoot, "assets", Path.GetFileName(logoUrl))
                : null;
            if (logo is not null && File.Exists(logo))
            {
                using var image = SKImage.FromEncodedData(logo);
                if (image is { Width: > 0, Height: > 0 })
                {
                    var scale = Math.Min(148f / image.Width, 42f / image.Height);
                    canvas.DrawImage(image, SKRect.Create(Left, 52, image.Width * scale, image.Height * scale),
                        new SKSamplingOptions(SKFilterMode.Linear));
                }
            }

            Text(quote.Reference, Right, 66, 14, Accent, rightAligned: true, maxWidth: Width - 160, bold: true);
            Text($"Revision {quote.Revision}", Right, 83, 9, Muted, rightAligned: true);
            y = 109;
            Paragraph(quote.Template.Heading, 22, Accent, bold: true);
            Paragraph(quote.Content.Title, 14, Ink);
            y += 12;

            var customer = new[] { quote.Customer.Name, quote.Customer.Email, quote.Customer.Phone }
                .OfType<string>().Where(value => !string.IsNullOrWhiteSpace(value)).ToArray();
            var dates = new List<string>
            {
                quote.IssuedAt is { } issued ? $"Issued {BusinessDate(issued)}" : "Issue date: Draft",
                $"Valid through {BusinessDate(quote.Content.ExpiresAt)}"
            };
            if (quote.Content.StartsAt is { } start)
                dates.Add($"Proposed {BusinessDate(start)} at {start.ToOffset(TimeSpan.FromHours(-5)):h:mm tt}");
            else if (quote.Content.AppointmentDate is { } appointment)
                dates.Add($"Proposed {appointment.ToString("dd MMM yyyy", CultureInfo.InvariantCulture)}");
            if (!string.IsNullOrWhiteSpace(quote.Content.Location)) dates.Add(quote.Content.Location);

            float columnWidth = (Width - 32) / 2;
            var customerLines = customer.SelectMany(value => Wrap(value, columnWidth, 10)).ToArray();
            var dateLines = dates.SelectMany(value => Wrap(value, columnWidth, 10)).ToArray();
            int lineCount = Math.Max(customerLines.Length, dateLines.Length);
            // Keep unusually large imported fields readable across pages.
            if (lineCount * 14 + 30 > Bottom - y)
            {
                Section("Prepared for", string.Join('\n', customer));
                Section("Quotation dates", string.Join('\n', dates));
                return;
            }
            float blockHeight = 28 + lineCount * 14;
            Fill(Left, y, Width, blockHeight, Tint);
            Text("Prepared for", Left + 12, y + 16, 9, Accent, bold: true);
            Text("Quotation dates", Left + columnWidth + 20, y + 16, 9, Accent, bold: true);
            for (int i = 0; i < customerLines.Length; i++)
                Text(customerLines[i], Left + 12, y + 31 + i * 14, 10, Ink);
            for (int i = 0; i < dateLines.Length; i++)
                Text(dateLines[i], Left + columnWidth + 20, y + 31 + i * 14, 10, Ink);
            y += blockHeight + 20;
        }

        public void Items()
        {
            var lines = quote.Pricing.Lines;
            if (lines.Count == 0) return;
            Ensure(72);
            Text($"Items and services  ·  {quote.Pricing.Currency}", Left, y + 10, 11, Accent, bold: true);
            y += 19;
            TableHeader();

            for (int i = 0; i < lines.Count; i++)
            {
                var line = lines[i];
                var description = Wrap(quote.Content.Lines[i].Description, 193, 10);
                var amounts = new[] { line.Quantity.ToString(CultureInfo.InvariantCulture), Number(line.UnitPrice),
                    Number(line.Discount), Number(line.Tax), Number(line.Total) };

                for (int offset = 0; offset < description.Count;)
                {
                    int rowLimit = (int)((Bottom - y - 12) / 14);
                    if (rowLimit < 1 || offset == 0 && description.Count > rowLimit && description.Count <= 48)
                    {
                        BeginPage();
                        TableHeader();
                        rowLimit = (int)((Bottom - y - 12) / 14);
                    }
                    int count = Math.Min(rowLimit, description.Count - offset);
                    if (i % 2 == 1) Fill(Left, y, Width, count * 14 + 12, Tint);
                    for (int j = 0; j < count; j++)
                        Text(description[offset + j], Left + 10, y + 16 + j * 14, 10, Ink);
                    if (offset == 0)
                        for (int j = 0; j < amounts.Length; j++)
                            Text(amounts[j], AmountColumns[j].Right, y + 16, 9, Ink, rightAligned: true,
                                maxWidth: AmountColumns[j].Width, bold: j == amounts.Length - 1);
                    y += count * 14 + 12;
                    Fill(Left, y, Width, 0.5f, Rule);
                    offset += count;
                }
            }
            y += 18;
        }

        public void Totals()
        {
            var price = quote.Pricing;
            const float labelX = 321;
            Ensure(148);
            Text("Subtotal", labelX, y + 10, 10, Muted);
            Text(Money(price.Original), Right - 10, y + 10, 10, Ink, rightAligned: true, maxWidth: 120);
            Text("Discounts", labelX, y + 27, 10, Muted);
            Text(Money(-price.Discount), Right - 10, y + 27, 10, Ink, rightAligned: true, maxWidth: 120);
            Text("Net before tax", labelX, y + 44, 10, Muted);
            Text(Money(price.Net), Right - 10, y + 44, 10, Ink, rightAligned: true, maxWidth: 120);
            Text("Total tax", labelX, y + 61, 10, Muted);
            Text(Money(price.Tax), Right - 10, y + 61, 10, Ink, rightAligned: true, maxWidth: 120);
            Fill(labelX - 10, y + 73, Right - labelX + 10, 30, Accent);
            Text("Quotation total", labelX, y + 92, 11, White, bold: true);
            Text(Money(price.Total), Right - 10, y + 92, 12, White, rightAligned: true, maxWidth: 120, bold: true);
            Text("Required deposit", labelX, y + 121, 10, Accent, bold: true);
            Text(Money(quote.Content.Deposit), Right - 10, y + 121, 10, Accent, rightAligned: true, maxWidth: 120, bold: true);
            y += 146;

            var tax = price.TaxBreakdown;
            if (tax.Count == 0) return;
            Ensure(32);
            Text("Tax breakdown", Left, y + 10, 10, Accent, bold: true);
            y += 18;
            foreach (var group in tax)
            {
                Ensure(16);
                string label = group.Tax.RateName ?? group.Tax.CategoryName ?? group.Tax.Treatment.ToString();
                Text($"{label} ({group.Tax.Rate.ToString("0.####", CultureInfo.InvariantCulture)}%)",
                    Left, y + 10, 9, Muted, maxWidth: Width - 125);
                Text(Money(group.TaxAmount), Right, y + 10, 9, Muted, rightAligned: true, maxWidth: 120);
                y += 16;
            }
            y += 6;
        }

        public void Section(string? heading, string? value)
        {
            if (string.IsNullOrWhiteSpace(value)) return;
            Ensure(heading is null ? 16 : 34);
            if (heading is not null)
            {
                Text(heading, Left, y + 11, 11, Accent, bold: true);
                y += 17;
            }
            Paragraph(value, 10, Ink);
            y += 10;
        }

        private void TableHeader()
        {
            Fill(Left, y, Width, 24, Accent);
            Text("Description", Left + 10, y + 15, 9, White, bold: true);
            foreach (var column in AmountColumns)
                Text(column.Header, column.Right, y + 15, 9, White, rightAligned: true, bold: true);
            y += 24;
        }

        private void Paragraph(string value, float size, SKColor color, bool bold = false)
        {
            foreach (string line in Wrap(value, Width, size, bold))
            {
                Ensure(size + 4);
                Text(line, Left, y + size, size, color, bold: bold);
                y += size + 4;
            }
        }

        private List<string> Wrap(string value, float maxWidth, float size, bool bold = false)
        {
            font.Size = size;
            font.Embolden = bold;
            var lines = new List<string>();
            foreach (string paragraph in value.Replace("\r", "").Split('\n'))
            {
                string line = "";
                foreach (string word in paragraph.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
                {
                    string candidate = line.Length == 0 ? word : $"{line} {word}";
                    if (font.MeasureText(candidate) <= maxWidth)
                    {
                        line = candidate;
                        continue;
                    }

                    if (line.Length > 0) lines.Add(line);
                    line = "";
                    if (font.MeasureText(word) <= maxWidth)
                    {
                        line = word;
                        continue;
                    }

                    var characters = StringInfo.GetTextElementEnumerator(word);
                    while (characters.MoveNext())
                    {
                        string character = characters.GetTextElement();
                        if (line.Length > 0 && font.MeasureText(line + character) > maxWidth)
                        {
                            lines.Add(line);
                            line = "";
                        }
                        line += character;
                    }
                }
                lines.Add(line);
            }
            return lines;
        }

        private void Ensure(float height)
        {
            if (y + height > Bottom) BeginPage();
        }

        private void Text(string value, float x, float baseline, float size, SKColor color,
            bool rightAligned = false, float maxWidth = Width, bool bold = false)
        {
            font.Size = size;
            font.Embolden = bold;
            float measured = font.MeasureText(value);
            if (measured > maxWidth) font.Size *= maxWidth / measured;
            paint.Color = color;
            canvas.DrawText(value, x, baseline, rightAligned ? SKTextAlign.Right : SKTextAlign.Left, font, paint);
        }

        private void Fill(float x, float top, float width, float height, SKColor color)
        {
            paint.Color = color;
            canvas.DrawRect(x, top, width, height, paint);
        }

        private static string BusinessDate(DateTimeOffset value) =>
            value.ToOffset(TimeSpan.FromHours(-5)).ToString("dd MMM yyyy", CultureInfo.InvariantCulture);

        private static string Number(decimal amount) => amount.ToString("N2", CultureInfo.InvariantCulture);
        private string Money(decimal amount) => $"{quote.Pricing.Currency} {Number(amount)}";
    }
}
