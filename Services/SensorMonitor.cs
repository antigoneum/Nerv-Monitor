using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Security.Principal;
using RemoteSensorPanel.Models;

namespace RemoteSensorPanel.Services;

public sealed class SensorMonitor : BackgroundService
{
    private static readonly TimeSpan RefreshInterval = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan StartupProbeInterval = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan StartupProbeTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan ProcessTopRefreshInterval = TimeSpan.FromMilliseconds(1000);
    private static readonly TimeSpan ProcessTopErrorBackoff = TimeSpan.FromMilliseconds(800);
    private static readonly TimeSpan ConnectivityHttpTimeout = TimeSpan.FromMilliseconds(900);
    private static readonly ConnectivityProbe[] ConnectivityProbes =
    [
        new("google", "GOOGLE", "https://www.google.com/generate_204"),
        new("lan", "LAN 6.100", "192.168.6.100"),
        new("bilibili", "BILIBILI", "https://www.bilibili.com/"),
        new("github", "GITHUB", "https://github.com/"),
        new("openai", "OPENAI", "https://openai.com/"),
        new("claude", "CLAUDE", "https://claude.ai/")
    ];
    private readonly HttpClient _httpClient = new()
    {
        Timeout = ConnectivityHttpTimeout
    };
    private readonly Aida64SensorReader _aida64 = new();
    private readonly AfterburnerSensorReader _afterburner = new();
    private readonly RtssSensorReader _rtss = new();
    private readonly ProcessTopReader _processTop = new();
    private readonly MusicSessionReader _music = new();
    private readonly ILogger<SensorMonitor> _logger;
    private readonly object _sync = new();
    private readonly object _processTopSync = new();
    private volatile bool _processTopEnabled = false;
    private DateTimeOffset _lastConnectivityProbeAt = DateTimeOffset.MinValue;
    private int _connectivityProbeCursor = -1;
    private bool _googleReachable;
    private string? _internetError = "not checked";
    private IReadOnlyList<ConnectivityCheck> _connectivityChecks = InitialConnectivityChecks();
    private IReadOnlyList<SensorReading> _processTopSensors = Array.Empty<SensorReading>();

    public SensorMonitor(ILogger<SensorMonitor> logger)
    {
        _logger = logger;
        Current = EmptySnapshot(null);
    }

    public SensorSnapshot Current { get; private set; }
    public string? LastAida64Error { get; private set; }
    public string? LastAfterburnerError { get; private set; }
    public string? LastRtssError { get; private set; }
    public string? LastProcessTopError => _processTop.LastEtwError;
    public bool ProcessTopEnabled => _processTopEnabled;
    public bool GoogleReachable => _googleReachable;
    public string? InternetError => _internetError;
    public IReadOnlyList<ConnectivityCheck> ConnectivityChecks => _connectivityChecks;

    public override void Dispose()
    {
        _processTop.Dispose();
        _httpClient.Dispose();
        base.Dispose();
    }

    public SensorSummary GetSummary()
    {
        var snapshot = Current;
        var sensors = snapshot.Sensors;

        return new SensorSummary(
            snapshot.UpdatedAt,
            snapshot.IsAdministrator,
            snapshot.HardwareCount,
            snapshot.SensorCount,
            snapshot.SourceName,
            snapshot.Error,
            BuildMetrics(sensors),
            sensors.GroupBy(sensor => sensor.Group).ToDictionary(group => group.Key, group => group.Count()),
            sensors.GroupBy(sensor => sensor.Type).ToDictionary(group => group.Key, group => group.Count()));
    }

    public void SetProcessTopEnabled(bool enabled)
    {
        _processTopEnabled = enabled;
        if (!enabled)
        {
            _processTop.Reset();
            WriteProcessTopSensorsSnapshot(Array.Empty<SensorReading>());
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await WaitForRequiredSensorSourcesAsync(stoppingToken);
        if (stoppingToken.IsCancellationRequested)
        {
            return;
        }

        var processTopTask = RunProcessTopLoopAsync(stoppingToken);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                Refresh();
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Unable to refresh hardware sensors.");
                Current = EmptySnapshot(ex.Message);
            }

            try
            {
                await Task.Delay(RefreshInterval, stoppingToken);
            }
            catch (TaskCanceledException)
            {
                break;
            }
        }

        try
        {
            await processTopTask;
        }
        catch (OperationCanceledException)
        {
            // Ignore cancellation on shutdown.
        }
    }

    private async Task WaitForRequiredSensorSourcesAsync(CancellationToken stoppingToken)
    {
        var startedAt = DateTimeOffset.Now;
        while (!stoppingToken.IsCancellationRequested)
        {
            var now = DateTimeOffset.Now;
            var aidaReady = _aida64.TryRead(now, out _, out var aidaError);
            var afterburnerReady = _afterburner.TryRead(now, out _, out var afterburnerError);
            var rtssReady = _rtss.TryProbe(out var rtssError);

            LastAida64Error = aidaReady ? null : aidaError;
            LastAfterburnerError = afterburnerReady ? null : afterburnerError;
            LastRtssError = rtssReady ? null : rtssError;

            if (aidaReady && afterburnerReady && rtssReady)
            {
                return;
            }

            if (now - startedAt >= StartupProbeTimeout)
            {
                _logger.LogWarning(
                    "Sensor startup wait timed out after {TimeoutSeconds} seconds. AIDA64 ready: {AidaReady}; MSI Afterburner ready: {AfterburnerReady}; RTSS ready: {RtssReady}.",
                    StartupProbeTimeout.TotalSeconds,
                    aidaReady,
                    afterburnerReady,
                    rtssReady);
                return;
            }

            lock (_sync)
            {
                Current = EmptySnapshot(ComposeStartupWaitError(
                    aidaReady,
                    aidaError,
                    afterburnerReady,
                    afterburnerError,
                    rtssReady,
                    rtssError,
                    StartupProbeTimeout - (now - startedAt)));
            }

            try
            {
                await Task.Delay(StartupProbeInterval, stoppingToken);
            }
            catch (TaskCanceledException)
            {
                break;
            }
        }
    }

    private void Refresh()
    {
        lock (_sync)
        {
            var now = DateTimeOffset.Now;
            RefreshInternetStatus(now);
            var afterburnerSensors = ReadAfterburnerSensors(now);
            var rtssSensors = ReadRtssSensors(now);
            var processTopSensors = ReadProcessTopSensorsSnapshot();
            var musicSensors = _music.Read(now);

            if (_aida64.TryRead(now, out var aidaSensors, out var aidaError))
            {
                LastAida64Error = null;
                var mergedSensors = MergeSensors(aidaSensors, afterburnerSensors, rtssSensors, processTopSensors, musicSensors);

                Current = new SensorSnapshot(
                    now,
                    IsRunningAsAdministrator(),
                    CountHardware(mergedSensors),
                    mergedSensors.Count,
                    ComposeSourceName("AIDA64 Extreme", UsesAfterburnerSupplement(mergedSensors), rtssSensors.Count > 0),
                    _googleReachable,
                    _internetError,
                    _connectivityChecks,
                    null,
                    mergedSensors);
                return;
            }

            LastAida64Error = aidaError;

            if (afterburnerSensors.Count > 0 || rtssSensors.Count > 0 || processTopSensors.Count > 0 || musicSensors.Count > 0)
            {
                var orderedSensors = OrderSensors(afterburnerSensors.Concat(rtssSensors).Concat(processTopSensors).Concat(musicSensors));
                Current = new SensorSnapshot(
                    now,
                    IsRunningAsAdministrator(),
                    CountHardware(orderedSensors),
                    orderedSensors.Count,
                    ComposeFallbackSourceName(afterburnerSensors.Count > 0, rtssSensors.Count > 0),
                    _googleReachable,
                    _internetError,
                    _connectivityChecks,
                    null,
                    orderedSensors);
                return;
            }

            Current = EmptySnapshot(ComposeUnavailableError(aidaError, LastAfterburnerError, LastRtssError));
        }
    }

    private async Task RunProcessTopLoopAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!_processTopEnabled)
                {
                    WriteProcessTopSensorsSnapshot(Array.Empty<SensorReading>());
                    await Task.Delay(ProcessTopRefreshInterval, stoppingToken);
                    continue;
                }

                var sensors = _processTop.Read(DateTimeOffset.Now);
                WriteProcessTopSensorsSnapshot(sensors);
                await Task.Delay(ProcessTopRefreshInterval, stoppingToken);
            }
            catch (TaskCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Unable to refresh top process sensors.");
                WriteProcessTopSensorsSnapshot(Array.Empty<SensorReading>());
                try
                {
                    await Task.Delay(ProcessTopErrorBackoff, stoppingToken);
                }
                catch (TaskCanceledException)
                {
                    break;
                }
            }
        }
    }

    private IReadOnlyList<SensorReading> ReadProcessTopSensorsSnapshot()
    {
        lock (_processTopSync)
        {
            return _processTopSensors;
        }
    }

    private void WriteProcessTopSensorsSnapshot(IReadOnlyList<SensorReading> sensors)
    {
        var snapshot = sensors.Count == 0
            ? Array.Empty<SensorReading>()
            : sensors.ToArray();
        lock (_processTopSync)
        {
            _processTopSensors = snapshot;
        }
    }

    private void RefreshInternetStatus(DateTimeOffset now)
    {
        if (now - _lastConnectivityProbeAt < RefreshInterval)
        {
            return;
        }

        _lastConnectivityProbeAt = now;
        _connectivityProbeCursor = (_connectivityProbeCursor + 1) % ConnectivityProbes.Length;

        var probe = ConnectivityProbes[_connectivityProbeCursor];
        var latest = CheckConnectivity(probe, now);
        var byKey = _connectivityChecks.ToDictionary(item => item.Key, item => item);
        byKey[latest.Key] = latest;
        _connectivityChecks = ConnectivityProbes
            .Select(item => byKey.TryGetValue(item.Key, out var check)
                ? check
                : new ConnectivityCheck(item.Key, item.Label, item.Target, false, null, null, "not checked", now))
            .ToArray();

        var google = _connectivityChecks.FirstOrDefault(check => check.Key == "google");
        _googleReachable = google?.Reachable == true;
        _internetError = _googleReachable ? null : google?.Error ?? "Google unreachable";
    }

    private ConnectivityCheck CheckConnectivity(ConnectivityProbe probe, DateTimeOffset now)
    {
        if (probe.Key == "lan")
        {
            return CheckPing(probe, now);
        }

        return CheckHttp(probe, now);
    }

    private ConnectivityCheck CheckPing(ConnectivityProbe probe, DateTimeOffset now)
    {
        var stopwatch = Stopwatch.StartNew();
        try
        {
            using var ping = new Ping();
            var reply = ping.Send(probe.Target, 700);
            stopwatch.Stop();
            var reachable = reply.Status == IPStatus.Success;
            return new ConnectivityCheck(
                probe.Key,
                probe.Label,
                probe.Target,
                reachable,
                reachable ? reply.RoundtripTime : null,
                null,
                reachable ? null : reply.Status.ToString(),
                now);
        }
        catch (Exception ex)
        {
            stopwatch.Stop();
            return new ConnectivityCheck(probe.Key, probe.Label, probe.Target, false, null, null, ex.Message, now);
        }
    }

    private ConnectivityCheck CheckHttp(ConnectivityProbe probe, DateTimeOffset now)
    {
        var stopwatch = Stopwatch.StartNew();
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, probe.Target);
            using var response = _httpClient.Send(request, HttpCompletionOption.ResponseHeadersRead);
            stopwatch.Stop();
            var statusCode = (int)response.StatusCode;
            var reachable = probe.Key is "google" or "bilibili"
                ? response.IsSuccessStatusCode
                : statusCode < 500;

            return new ConnectivityCheck(
                probe.Key,
                probe.Label,
                probe.Target,
                reachable,
                stopwatch.ElapsedMilliseconds,
                statusCode,
                reachable ? null : $"HTTP {statusCode}",
                now);
        }
        catch (Exception ex)
        {
            stopwatch.Stop();
            return new ConnectivityCheck(probe.Key, probe.Label, probe.Target, false, null, null, ex.Message, now);
        }
    }

    private IReadOnlyList<SensorReading> ReadAfterburnerSensors(DateTimeOffset now)
    {
        if (_afterburner.TryRead(now, out var sensors, out var error))
        {
            LastAfterburnerError = null;
            return sensors;
        }

        LastAfterburnerError = error;
        return Array.Empty<SensorReading>();
    }

    private IReadOnlyList<SensorReading> ReadRtssSensors(DateTimeOffset now)
    {
        if (_rtss.TryRead(now, out var sensors, out var error))
        {
            LastRtssError = null;
            return sensors;
        }

        LastRtssError = error;
        return Array.Empty<SensorReading>();
    }

    private static string ComposeStartupWaitError(
        bool aidaReady,
        string? aidaError,
        bool afterburnerReady,
        string? afterburnerError,
        bool rtssReady,
        string? rtssError,
        TimeSpan remaining)
    {
        var waiting = new List<string>();
        if (!aidaReady)
        {
            waiting.Add($"AIDA64 ({aidaError ?? "not ready"})");
        }
        if (!afterburnerReady)
        {
            waiting.Add($"MSI Afterburner ({afterburnerError ?? "not ready"})");
        }
        if (!rtssReady)
        {
            waiting.Add($"RTSS ({rtssError ?? "not ready"})");
        }

        return $"Waiting for sensor sources ({Math.Max(0, Math.Ceiling(remaining.TotalSeconds))}s before fallback): {string.Join("; ", waiting)}";
    }

    private static IReadOnlyList<SensorReading> MergeSensors(
        IReadOnlyList<SensorReading> aidaSensors,
        IReadOnlyList<SensorReading> afterburnerSensors,
        IReadOnlyList<SensorReading> rtssSensors,
        IReadOnlyList<SensorReading> processTopSensors,
        IReadOnlyList<SensorReading> musicSensors)
    {
        var merged = aidaSensors.ToList();

        foreach (var sensor in afterburnerSensors.Where(ShouldUseAsAidaSupplement))
        {
            // Keep Afterburner fan telemetry available even when AIDA64 also reports fan-like values,
            // so frontend can explicitly prioritize MSI Afterburner fan channels.
            if (sensor.Type != "Fan" && HasBetterAidaSensor(merged, sensor))
            {
                continue;
            }

            merged.Add(sensor with
            {
                Id = $"afterburner-supplement:{sensor.Id}",
                HardwareName = $"{sensor.HardwareName} (Afterburner)"
            });
        }

        merged.AddRange(rtssSensors);
        merged.AddRange(processTopSensors);
        merged.AddRange(musicSensors);
        return OrderSensors(merged);
    }

    private static bool ShouldUseAsAidaSupplement(SensorReading sensor)
    {
        if (!sensor.Value.HasValue || sensor.Group != "gpu")
        {
            return false;
        }

        return sensor.Type switch
        {
            "Clock" => IsGpuCoreClock(sensor.Name),
            "Load" => IsGpuCoreLoad(sensor.Name),
            "Fan" => true,
            _ => false
        };
    }

    private static bool HasBetterAidaSensor(IReadOnlyList<SensorReading> aidaSensors, SensorReading supplement)
    {
        var candidates = aidaSensors.Where(sensor =>
            sensor.Group == supplement.Group &&
            sensor.Type == supplement.Type &&
            sensor.Value.HasValue);

        return supplement.Type switch
        {
            "Clock" => candidates.Any(sensor => IsGpuCoreClock(sensor.Name)),
            "Load" => candidates.Any(sensor => IsGpuCoreLoad(sensor.Name)),
            _ => candidates.Any()
        };
    }

    private static bool IsGpuCoreClock(string name)
    {
        if (name.Contains("Memory", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("VRAM", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return name.Contains("Core", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("GPU Clock", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsGpuCoreLoad(string name)
    {
        if (name.Contains("BUS", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("Memory", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("FB", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("MC", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("VID", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("Video", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return name.Contains("Core", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("GPU usage", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("GPU Utilization", StringComparison.OrdinalIgnoreCase);
    }

    private static IReadOnlyList<SummaryMetric> BuildMetrics(IReadOnlyList<SensorReading> sensors)
    {
        return new[]
        {
            BuildMetric("cpu-temp", "CPU Temp", "cpu", "Temperature", sensors, PickHighest),
            BuildMetric("gpu-temp", "GPU Temp", "gpu", "Temperature", sensors, PickHighest),
            BuildMetric("cpu-load", "CPU Load", "cpu", "Load", sensors, PickHighest),
            BuildMetric("gpu-load", "GPU Load", "gpu", "Load", sensors, PickGpuCoreLoad),
            BuildMetric("memory-load", "Memory", "memory", "Load", sensors, PickHighest),
            BuildMetric("cpu-clock", "CPU Clock", "cpu", "Clock", sensors, PickHighest),
            BuildMetric("gpu-clock", "GPU Clock", "gpu", "Clock", sensors, PickGpuCoreClock),
            BuildMetric("fan", "Fan", "system", "Fan", sensors, PickHighest),
            BuildMetric("power", "Power", "cpu", "Power", sensors, PickHighest),
            BuildMetric("fps", "FPS", "performance", "FrameRate", sensors, PickHighest),
            BuildMetric("frame-time", "Frame Time", "performance", "FrameTime", sensors, PickHighest)
        };
    }

    private static SummaryMetric BuildMetric(
        string key,
        string label,
        string group,
        string type,
        IReadOnlyList<SensorReading> sensors,
        Func<IEnumerable<SensorReading>, SensorReading?> picker)
    {
        var sensor = picker(sensors.Where(item => item.Group == group && item.Type == type && item.Value.HasValue));

        if (sensor is null && group == "system")
        {
            sensor = picker(sensors.Where(item => item.Type == type && item.Value.HasValue));
        }

        return new SummaryMetric(
            key,
            label,
            group,
            type,
            sensor?.Value,
            sensor?.Unit ?? UnitForName(type),
            sensor?.Min,
            sensor?.Max,
            sensor is null ? null : $"{sensor.HardwareName} / {sensor.Name}");
    }

    private static SensorReading? PickHighest(IEnumerable<SensorReading> sensors)
    {
        return sensors
            .Where(sensor => sensor.Value.HasValue)
            .OrderByDescending(sensor => sensor.Value)
            .FirstOrDefault();
    }

    private static SensorReading? PickGpuCoreClock(IEnumerable<SensorReading> sensors)
    {
        var candidates = sensors.Where(sensor => sensor.Value.HasValue).ToArray();
        return candidates.FirstOrDefault(sensor => IsGpuCoreClock(sensor.Name)) ??
            PickHighest(candidates);
    }

    private static SensorReading? PickGpuCoreLoad(IEnumerable<SensorReading> sensors)
    {
        var candidates = sensors.Where(sensor => sensor.Value.HasValue).ToArray();
        return candidates.FirstOrDefault(sensor => IsGpuCoreLoad(sensor.Name)) ??
            PickHighest(candidates);
    }

    private static IReadOnlyList<SensorReading> OrderSensors(IEnumerable<SensorReading> sensors)
    {
        return sensors
            .OrderBy(sensor => GroupRank(sensor.Group))
            .ThenBy(sensor => SensorTypeRank(sensor.Type))
            .ThenBy(sensor => sensor.HardwareName)
            .ThenBy(sensor => sensor.Name)
            .ToArray();
    }

    private static int CountHardware(IEnumerable<SensorReading> sensors)
    {
        return sensors.Select(sensor => sensor.HardwareName).Distinct().Count();
    }

    private static bool UsesAfterburnerSupplement(IEnumerable<SensorReading> sensors)
    {
        return sensors.Any(sensor => sensor.Id.StartsWith("afterburner-supplement:", StringComparison.Ordinal));
    }

    private static SensorSnapshot EmptySnapshot(string? error)
    {
        return new SensorSnapshot(
            DateTimeOffset.Now,
            IsRunningAsAdministrator(),
            0,
            0,
            "none",
            false,
            "not checked",
            InitialConnectivityChecks(),
            error,
            Array.Empty<SensorReading>());
    }

    private static string ComposeSourceName(string primary, bool usesAfterburner, bool usesRtss)
    {
        var parts = new List<string> { primary };
        if (usesAfterburner)
        {
            parts.Add("MSI Afterburner");
        }
        if (usesRtss)
        {
            parts.Add("RTSS");
        }

        return string.Join(" + ", parts);
    }

    private static string ComposeFallbackSourceName(bool usesAfterburner, bool usesRtss)
    {
        var parts = new List<string>();
        if (usesAfterburner)
        {
            parts.Add("MSI Afterburner");
        }
        if (usesRtss)
        {
            parts.Add("RTSS");
        }

        return parts.Count > 0 ? string.Join(" + ", parts) : "OFFLINE";
    }

    private static string ComposeUnavailableError(string? aidaError, string? afterburnerError, string? rtssError)
    {
        return $"AIDA64 unavailable: {aidaError ?? "unknown"}; MSI Afterburner unavailable: {afterburnerError ?? "unknown"}; RTSS unavailable: {rtssError ?? "unknown"}";
    }

    private static string UnitForName(string type)
    {
        return type switch
        {
            "Temperature" => "C",
            "Load" => "%",
            "Clock" => "MHz",
            "Fan" => "RPM",
            "Power" => "W",
            "NetworkRate" => "KB/s",
            "FrameRate" => "FPS",
            "FrameTime" => "ms",
            _ => string.Empty
        };
    }

    public static int GroupRank(string group)
    {
        return group switch
        {
            "cpu" => 0,
            "gpu" => 1,
            "memory" => 2,
            "system" => 3,
            "storage" => 4,
            "network" => 5,
            "performance" => 6,
            "process" => 7,
            "music" => 8,
            _ => 9
        };
    }

    public static int SensorTypeRank(string type)
    {
        return type switch
        {
            "Temperature" => 0,
            "Load" => 1,
            "Clock" => 2,
            "Power" => 3,
            "Fan" => 4,
            "Voltage" => 5,
            "NetworkRate" => 6,
            "FrameRate" => 7,
            "FrameTime" => 8,
            "DataRate" => 9,
            "Text" => 9,
            "State" => 10,
            "Time" => 11,
            _ => 9
        };
    }

    private static IReadOnlyList<ConnectivityCheck> InitialConnectivityChecks()
    {
        var now = DateTimeOffset.Now;
        return ConnectivityProbes
            .Select(probe => new ConnectivityCheck(
                probe.Key,
                probe.Label,
                probe.Target,
                false,
                null,
                null,
                "not checked",
                now))
            .ToArray();
    }

    private static bool IsRunningAsAdministrator()
    {
        if (!OperatingSystem.IsWindows())
        {
            return false;
        }

        using var identity = WindowsIdentity.GetCurrent();
        var principal = new WindowsPrincipal(identity);
        return principal.IsInRole(WindowsBuiltInRole.Administrator);
    }

    private readonly record struct ConnectivityProbe(string Key, string Label, string Target);
}
