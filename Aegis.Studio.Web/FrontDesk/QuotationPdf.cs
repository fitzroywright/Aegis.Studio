using System.Globalization;
using SkiaSharp;

namespace Aegis.Studio.Web.FrontDesk;

public static class QuotationPdf
{
    public static byte[] Render(QuotationDocument quote, string webRoot)
    {
        using var output = new MemoryStream();
        using var doc = SKDocument.CreatePdf(output);
        using var textPaint = new SKPaint { Color = new SKColor(27, 33, 41), IsAntialias = true };
        using var fontStream = typeof(QuotationPdf).Assembly.GetManifestResourceStream("Studio.Quotation.Inter-Regular.ttf")
            ?? throw new InvalidOperationException("The quotation PDF font is missing.");
        using var typeface = SKTypeface.FromStream(fontStream)
            ?? throw new InvalidOperationException("The quotation PDF font could not be loaded.");
        using var font = new SKFont(typeface, 11);
        SKCanvas canvas = doc.BeginPage(595, 842);
        float y = 55;
        void Write(string text, float size = 11)
        {
            font.Size = size;
            foreach (var paragraph in text.Replace("\r", "").Split('\n'))
            {
                string line = "";
                foreach (string word in paragraph.Split(' '))
                {
                    var next = line.Length == 0 ? word : $"{line} {word}";
                    if (font.MeasureText(next) > 505 && line.Length > 0)
                    {
                        Draw(line);
                        line = word;
                    }
                    else line = next;
                }
                Draw(line);
            }
            void Draw(string value)
            {
                if (y > 798)
                {
                    doc.EndPage();
                    canvas = doc.BeginPage(595, 842);
                    y = 50;
                }
                canvas.DrawText(value, 45, y, SKTextAlign.Left, font, textPaint);
                y += size + 5;
            }
        }

        string logo = Path.Combine(webRoot, "assets", Path.GetFileName(quote.Template.LogoUrl ?? "bryan-studios-logo.png"));
        if (File.Exists(logo))
        {
            using var image = SKImage.FromEncodedData(logo);
            if (image is not null)
            {
                canvas.DrawImage(image, SKRect.Create(45, 32, Math.Min(150, 40f * image.Width / image.Height), 40), new SKSamplingOptions(SKFilterMode.Linear));
                y = 94;
            }
        }
        var price = quote.Pricing;
        string Money(decimal amount) => $"{price.Currency} {amount.ToString("N2", CultureInfo.InvariantCulture)}";
        Write(quote.Template.Heading, 22);
        Write($"{quote.Reference}   Revision {quote.Revision}", 13);
        Write(quote.Content.Title, 14);
        Write(string.Join(" | ", new[] { quote.Customer.Name, quote.Customer.Email, quote.Customer.Phone }.Where(x => !string.IsNullOrWhiteSpace(x))));
        Write($"Issued {quote.IssuedAt?.ToString("yyyy-MM-dd") ?? "Draft"}    Valid through {quote.Content.ExpiresAt:yyyy-MM-dd}");
        y += 12;

        foreach (var (line, i) in price.Lines.Select((line, index) => (line, index)))
        {
            Write($"{line.Quantity} × {quote.Content.Lines[i].Description}    {Money(line.UnitPrice)} each");
            Write($"    Discount {Money(line.Discount)}   Net {Money(line.Net)}   Tax {Money(line.Tax)}   Total {Money(line.Total)}");
        }
        y += 10;
        foreach (var group in price.Lines.SelectMany(l => l.Components).GroupBy(c => c.Tax))
            Write($"{group.Key.RateName ?? group.Key.CategoryName ?? group.Key.Treatment.ToString()} {group.Key.Rate:0.####}%    {Money(group.Sum(x => x.TaxAmount))}");
        Write($"Discounts {Money(price.Discount)}    Net {Money(price.Net)}    Tax {Money(price.Tax)}");
        Write($"Grand total {Money(price.Total)}", 15);
        Write($"Required deposit {Money(quote.Content.Deposit)}", 13);
        y += 10;
        if (quote.Content.CustomerNotes is { Length: > 0 } notes) Write(notes);
        if (quote.Content.Terms is { Length: > 0 } terms)
        {
            Write("Terms and conditions", 13);
            Write(terms);
        }
        if (quote.Template.Instructions is { Length: > 0 } instructions) Write(instructions);
        if (quote.Template.Footer is { Length: > 0 } footer) Write(footer);
        doc.EndPage();
        doc.Close();
        return output.ToArray();
    }
}
