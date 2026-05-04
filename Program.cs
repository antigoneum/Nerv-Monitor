using RemoteSensorPanel.Services;

var builder = WebApplication.CreateBuilder(args);

builder.WebHost.ConfigureKestrel((context, options) =>
{
    var settings = context.Configuration.GetSection("RemotePanel");
    var httpPort = settings.GetValue("HttpPort", 5077);
    var httpsPort = settings.GetValue("HttpsPort", 5078);
    var certPath = settings["HttpsCertificatePath"];
    var certPassword = settings["HttpsCertificatePassword"];

    options.ListenAnyIP(httpPort);

    if (string.IsNullOrWhiteSpace(certPath))
    {
        return;
    }

    var resolvedCertPath = Path.IsPathRooted(certPath)
        ? certPath
        : Path.Combine(context.HostingEnvironment.ContentRootPath, certPath);

    if (!File.Exists(resolvedCertPath))
    {
        Console.WriteLine($"HTTPS disabled: certificate file not found at '{resolvedCertPath}'.");
        return;
    }

    options.ListenAnyIP(httpsPort, listenOptions =>
    {
        if (string.IsNullOrEmpty(certPassword))
        {
            listenOptions.UseHttps(resolvedCertPath);
            return;
        }

        listenOptions.UseHttps(resolvedCertPath, certPassword);
    });
});

builder.Services.AddSingleton<SensorMonitor>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<SensorMonitor>());

var app = builder.Build();

app.Use(async (context, next) =>
{
    context.Response.Headers.CacheControl = "no-store";
    await next();
});

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/api/health", (SensorMonitor monitor) => new
{
    ok = true,
    updatedAt = monitor.Current.UpdatedAt,
    isAdministrator = monitor.Current.IsAdministrator,
    sourceName = monitor.Current.SourceName,
    googleReachable = monitor.Current.GoogleReachable,
    internetError = monitor.Current.InternetError,
    connectivityChecks = monitor.Current.ConnectivityChecks,
    aida64Error = monitor.LastAida64Error,
    afterburnerError = monitor.LastAfterburnerError,
    rtssError = monitor.LastRtssError,
    processTopError = monitor.LastProcessTopError,
    sensorCount = monitor.Current.SensorCount,
    error = monitor.Current.Error
});

app.MapGet("/api/sensors", (SensorMonitor monitor) => monitor.Current);
app.MapGet("/api/summary", (SensorMonitor monitor) => monitor.GetSummary());
app.MapGet("/api/top-process/enabled", (SensorMonitor monitor) => Results.Ok(new
{
    enabled = monitor.ProcessTopEnabled
}));
app.MapPost("/api/top-process/enabled", async (HttpContext context, SensorMonitor monitor) =>
{
    var payload = await context.Request.ReadFromJsonAsync<TopProcessToggleRequest>();
    if (payload is null)
    {
        return Results.BadRequest(new { error = "Invalid request body." });
    }

    monitor.SetProcessTopEnabled(payload.Enabled);
    return Results.Ok(new { enabled = monitor.ProcessTopEnabled });
});

app.MapFallbackToFile("index.html");

app.Run();

internal sealed record TopProcessToggleRequest(bool Enabled);
