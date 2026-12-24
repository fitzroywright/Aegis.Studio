using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppAudio(IConfiguration configuration)
{
    private string Ffmpeg => configuration["Messaging:WhatsApp:FFmpegPath"] ?? "ffmpeg";
    private string Ffprobe => configuration["Messaging:WhatsApp:FFprobePath"] ?? "ffprobe";

    internal async Task<(byte[] Bytes, double Seconds)> ConvertAsync(Stream source, bool toVoice, CancellationToken token)
    {
        var directory = Directory.CreateTempSubdirectory("studio-whatsapp-");
        try
        {
            string input = await CopyAsync(source, directory, token);
            string output = Path.Combine(directory.FullName, toVoice ? "voice.ogg" : "voice.mp3");
            double duration = await ProbeAsync(input, token);
            string[] codec = toVoice ? ["-c:a", "libopus", "-b:a", "32k"] : ["-c:a", "libmp3lame", "-b:a", "64k"];
            await RunAsync(Ffmpeg, ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
                "-i", input, "-map", "0:a:0", "-map_metadata", "-1", "-vn", "-sn", "-dn",
                "-ac", "1", "-ar", "48000", ..codec, "-fs", "16777217", output], token);
            if (new FileInfo(output).Length is <= 0 or > 16 * 1024 * 1024)
                throw new WhatsAppDispatchException("AudioSizeLimit");
            double converted = await ProbeAsync(output, token);
            if (Math.Abs(duration - converted) > 0.35) throw new WhatsAppDispatchException("IncompleteAudioConversion");
            return (await File.ReadAllBytesAsync(output, token), duration);
        }
        finally { directory.Delete(recursive: true); }
    }

    internal async Task<double> DurationAsync(Stream source, CancellationToken token)
    {
        var directory = Directory.CreateTempSubdirectory("studio-whatsapp-");
        try { return await ProbeAsync(await CopyAsync(source, directory, token), token); }
        finally { directory.Delete(recursive: true); }
    }

    private static async Task<string> CopyAsync(Stream source, DirectoryInfo directory, CancellationToken token)
    {
        string path = Path.Combine(directory.FullName, "source");
        await using var file = File.Create(path);
        await source.CopyToAsync(file, token);
        return path;
    }

    private async Task<double> ProbeAsync(string path, CancellationToken token)
    {
        string duration = await RunAsync(Ffprobe, ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries",
            "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path], token);
        if (!double.TryParse(duration.Trim(), CultureInfo.InvariantCulture, out double seconds) ||
            !double.IsFinite(seconds) || seconds <= 0)
            throw new WhatsAppDispatchException("InvalidAudioDuration");
        return seconds;
    }

    private static async Task<string> RunAsync(string program, string[] args, CancellationToken token)
    {
        var start = new ProcessStartInfo(program)
        {
            UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        foreach (string argument in args) start.ArgumentList.Add(argument);
        using var process = new Process { StartInfo = start };
        try { if (!process.Start()) throw new WhatsAppDispatchException("AudioConverterUnavailable"); }
        catch (Win32Exception) { throw new WhatsAppDispatchException("AudioConverterUnavailable"); }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
        var errors = process.StandardError.ReadToEndAsync(timeout.Token);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            await errors;
            if (process.ExitCode != 0) throw new WhatsAppDispatchException("AudioConversionFailed");
            return await output;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync(CancellationToken.None);
            token.ThrowIfCancellationRequested();
            throw new WhatsAppDispatchException("AudioConversionTimeout");
        }
    }
}
