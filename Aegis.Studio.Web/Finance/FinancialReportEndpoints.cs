using System.Globalization;
using System.IO.Compression;
using System.Security.Claims;
using System.Text;
using System.Xml;
using Aegis.Studio.Web.Persistence;
using SkiaSharp;
using static Aegis.Studio.Web.Finance.FinancialPermissions;

namespace Aegis.Studio.Web.Finance;

public static class FinancialReportEndpoints
{
    private static readonly Dictionary<string, (string Permission, string[] Reports)> Sections = new()
    {
        ["tax"] = (TaxReports, ["summary", "details", "taxable", "exempt", "zero", "rate", "category", "location", "refunds", "liability"]),
        ["discounts"] = (DiscountReports, ["summary", "employee", "product", "customer", "location", "promotion", "coupons", "audit", "gross-net"]),
        ["quotations"] = (QuoteReports, ["outstanding", "awaiting", "accepted", "declined", "expired", "converted", "conversion", "average", "aging", "pipeline", "employee", "location"]),
        ["sales"] = (FinancialPermissions.FinancialReports, ["daily", "product", "location", "employee", "bookings"]),
        ["register"] = (FinancialPermissions.FinancialReports, ["daily", "payments", "closing"])
    };

    public static void MapFinancialReports(this WebApplication app)
    {
        app.MapGet("/api/reports/commercial/options", (ClaimsPrincipal user, StudioDatabase db) =>
        {
            var showTax = Has(db, user, TaxReports);
            var showDiscounts = Has(db, user, DiscountReports);
            if (!showTax && !showDiscounts) return Results.Forbid();
            var config = new PricingConfigurationStore(db).Get();
            return Results.Ok(new
            {
                Categories = showTax ? config.Tax.Categories.Select(c => new { c.Id, c.Name }).ToArray() : [],
                Rates = showTax ? config.Tax.Rates.Select(r => new { r.Id, r.Name }).ToArray() : [],
                Rules = showDiscounts ? config.Rules.Select(r => new { r.Id, r.Name }).ToArray() : []
            });
        }).RequireAuthorization();

        app.MapGet("/api/reports/commercial/{section}/{report}", (string section, string report,
            [AsParameters] CommercialReportFilter filter, string? format, ClaimsPrincipal user, StudioDatabase db) =>
            PricingEndpoints.Run(() =>
            {
                if (!Sections.TryGetValue(section, out var options) || !options.Reports.Contains(report)) return Results.NotFound();
                if (!Has(db, user, options.Permission) || (format is not null && !Has(db, user, ExportReports)))
                    return Results.Forbid();
                var result = new FinancialReports(db).Create(section, report, filter, user);
                return format switch
                {
                    null => Results.Ok(result),
                    "csv" => Results.File(CommercialReportFiles.Csv(result), "text/csv; charset=utf-8", $"{section}-{report}.csv"),
                    "xlsx" => Results.File(CommercialReportFiles.Excel(result),
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", $"{section}-{report}.xlsx"),
                    "pdf" => Results.File(CommercialReportFiles.Pdf(result), "application/pdf", $"{section}-{report}.pdf"),
                    _ => Results.BadRequest(new { error = "Choose CSV, Excel or PDF." })
                };
            })).RequireAuthorization();
    }
}

internal static class CommercialReportFiles
{
    public static byte[] Csv(CommercialReport report)
    {
        string Safe(object? v)
        {
            var text = Text(v);
            if (v is string && text.Length > 0 && text[0] is '=' or '+' or '-' or '@' or '\t' or '\r')
                text = "'" + text;
            return "\"" + text.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
        }
        var rows = ReportRows(report).Select(row => string.Join(',', row.Select(Safe)));
        return Encoding.UTF8.GetBytes(string.Join("\r\n", rows) + "\r\n");
    }

    public static byte[] Excel(CommercialReport report)
    {
        using var output = new MemoryStream();
        using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            Entry("[Content_Types].xml", """
                <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
                <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
                <Default Extension="xml" ContentType="application/xml"/>
                <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
                <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
                </Types>
                """);
            Entry("_rels/.rels", """
                <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
                <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
                </Relationships>
                """);
            Entry("xl/workbook.xml", """
                <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                <sheets><sheet name="Studio report" sheetId="1" r:id="rId1"/></sheets>
                </workbook>
                """);
            Entry("xl/_rels/workbook.xml.rels", """
                <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
                <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
                </Relationships>
                """);
            using var stream = zip.CreateEntry("xl/worksheets/sheet1.xml").Open();
            using var writer = XmlWriter.Create(stream);
            const string ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
            writer.WriteStartElement("worksheet", ns);
            writer.WriteStartElement("sheetData", ns);
            foreach (var row in ReportRows(report))
            {
                writer.WriteStartElement("row", ns);
                foreach (var value in row)
                {
                    writer.WriteStartElement("c", ns);
                    if (value is decimal or int or long) writer.WriteElementString("v", ns, Text(value));
                    else
                    {
                        writer.WriteAttributeString("t", "inlineStr");
                        writer.WriteStartElement("is", ns);
                        writer.WriteElementString("t", ns, Clean(Text(value)));
                        writer.WriteEndElement();
                    }
                    writer.WriteEndElement();
                }
                writer.WriteEndElement();
            }
            writer.WriteEndElement();
            writer.WriteEndElement();

            void Entry(string path, string xml)
            {
                using var file = new StreamWriter(zip.CreateEntry(path).Open());
                file.Write(xml);
            }
        }
        return output.ToArray();
    }

    public static byte[] Pdf(CommercialReport report)
    {
        using var output = new MemoryStream();
        using var pdf = SKDocument.CreatePdf(output);
        using var font = new SKFont(SKTypeface.Default, 9);
        using var paint = new SKPaint { Color = SKColors.Black, IsAntialias = true };
        float y = 40;
        var canvas = pdf.BeginPage(842, 595);
        foreach (var row in ReportRows(report))
        {
            string line = string.Join("  |  ", row.Select(Text));
            while (line.Length > 0)
            {
                if (y > 565)
                {
                    pdf.EndPage();
                    canvas = pdf.BeginPage(842, 595);
                    y = 40;
                }
                var cut = line.Length;
                while (cut > 1 && font.MeasureText(line[..cut]) > 776) cut--;
                canvas.DrawText(line[..cut], 32, y, SKTextAlign.Left, font, paint);
                line = line[cut..];
                y += 15;
            }
            if (row.Length == 0) y += 8;
        }
        pdf.EndPage();
        pdf.Close();
        return output.ToArray();
    }

    private static IEnumerable<object?[]> ReportRows(CommercialReport report)
    {
        yield return [report.Title];
        yield return [report.Basis];
        foreach (var total in report.Totals) yield return [total.Key, total.Value];
        yield return [];
        yield return report.Columns.Cast<object?>().ToArray();
        foreach (var row in report.Rows) yield return row;
    }

    private static string Text(object? value) => Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
    private static string Clean(string value) => string.Concat(value.Where(c => char.IsSurrogate(c) || XmlConvert.IsXmlChar(c)));
}
