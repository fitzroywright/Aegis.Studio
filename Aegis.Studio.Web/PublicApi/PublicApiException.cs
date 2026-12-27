namespace Aegis.Studio.Web.PublicApi;

public sealed class PublicApiException(int status, string code, string message) : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}
