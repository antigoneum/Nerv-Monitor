namespace RemoteSensorPanel.Models;

public sealed record SensorReading(
    string Id,
    string HardwareName,
    string HardwareType,
    string Name,
    string Type,
    float? Value,
    float? Min,
    float? Max,
    string Unit,
    string Group,
    DateTimeOffset UpdatedAt);

public sealed record SensorSnapshot(
    DateTimeOffset UpdatedAt,
    bool IsAdministrator,
    int HardwareCount,
    int SensorCount,
    string SourceName,
    bool GoogleReachable,
    string? InternetError,
    IReadOnlyList<ConnectivityCheck> ConnectivityChecks,
    string? Error,
    IReadOnlyList<SensorReading> Sensors);

public sealed record ConnectivityCheck(
    string Key,
    string Label,
    string Target,
    bool Reachable,
    long? LatencyMs,
    int? StatusCode,
    string? Error,
    DateTimeOffset UpdatedAt);

public sealed record SummaryMetric(
    string Key,
    string Label,
    string Group,
    string Type,
    float? Value,
    string Unit,
    float? Min,
    float? Max,
    string? Source);

public sealed record SensorSummary(
    DateTimeOffset UpdatedAt,
    bool IsAdministrator,
    int HardwareCount,
    int SensorCount,
    string SourceName,
    string? Error,
    IReadOnlyList<SummaryMetric> Metrics,
    IReadOnlyDictionary<string, int> GroupCounts,
    IReadOnlyDictionary<string, int> TypeCounts);
