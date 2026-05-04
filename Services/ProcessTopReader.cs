using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using RemoteSensorPanel.Models;

namespace RemoteSensorPanel.Services;

internal sealed class ProcessTopReader : IDisposable
{
    private const string ProcessHardwareType = "ProcessMonitor";
    private static readonly TimeSpan StaleProcessRetention = TimeSpan.FromSeconds(10);
    private const float ThroughputEmaAlpha = 0.35f;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint ProcessVmRead = 0x0010;
    private readonly Dictionary<int, ProcessSample> _previousByPid = new();
    private readonly Dictionary<int, ProcessMetricsState> _metricsByPid = new();
    private readonly EtwProcessIoReader _ioReader = new();
    private readonly Dictionary<string, PerformanceCounter> _gpuCounterByInstance = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<int, float> _downloadEmaByPid = new();
    private readonly Dictionary<int, float> _uploadEmaByPid = new();
    private readonly Dictionary<int, float> _diskReadEmaByPid = new();
    private readonly Dictionary<int, float> _diskWriteEmaByPid = new();
    private DateTimeOffset? _lastCpuSampleAt;
    private DateTimeOffset? _lastIoSampleAt;
    private TopProcessMetricKind _nextMetricKind = TopProcessMetricKind.Cpu;

    public string? LastEtwError => _ioReader.LastError;

    public void Reset()
    {
        _previousByPid.Clear();
        _metricsByPid.Clear();
        _downloadEmaByPid.Clear();
        _uploadEmaByPid.Clear();
        _diskReadEmaByPid.Clear();
        _diskWriteEmaByPid.Clear();
        _lastCpuSampleAt = null;
        _lastIoSampleAt = null;
        _nextMetricKind = TopProcessMetricKind.Cpu;
        _ioReader.Stop();

        foreach (var counter in _gpuCounterByInstance.Values)
        {
            try
            {
                counter.Dispose();
            }
            catch
            {
                // Ignore dispose failures.
            }
        }

        _gpuCounterByInstance.Clear();
    }

    public IReadOnlyList<SensorReading> Read(DateTimeOffset now)
    {
        RefreshIoMetrics(now);
        switch (_nextMetricKind)
        {
            case TopProcessMetricKind.Cpu:
                RefreshCpuMetrics(now);
                _nextMetricKind = TopProcessMetricKind.Memory;
                break;
            case TopProcessMetricKind.Memory:
                RefreshMemoryMetrics(now);
                _nextMetricKind = TopProcessMetricKind.Gpu;
                break;
            default:
                RefreshGpuMetrics(now);
                _nextMetricKind = TopProcessMetricKind.Cpu;
                break;
        }

        PruneStaleMetrics(now);
        if (_metricsByPid.Count == 0)
        {
            return Array.Empty<SensorReading>();
        }

        var metrics = _metricsByPid.Values
            .Select(state => state.ToMetrics())
            .ToArray();
        var sensors = new List<SensorReading>(7);
        AddTopProcessSensor(sensors, metrics, "top-process-cpu", "TOP CPU PROCESS", "Load", "%", "process", item => item.CpuPercent, now);
        AddTopProcessSensor(sensors, metrics, "top-process-memory", "TOP MEMORY PROCESS", "Data", "MB", "process", item => item.MemoryMb, now);
        AddTopProcessSensor(sensors, metrics, "top-process-gpu", "TOP GPU PROCESS", "Load", "%", "process", item => item.GpuPercent, now);
        AddTopProcessSensor(sensors, metrics, "top-process-download", "TOP DOWNLOAD PROCESS", "NetworkRate", "KB/s", "process", item => item.DownloadKbPerSec, now, requirePositiveValue: true);
        AddTopProcessSensor(sensors, metrics, "top-process-upload", "TOP UPLOAD PROCESS", "NetworkRate", "KB/s", "process", item => item.UploadKbPerSec, now, requirePositiveValue: true);
        AddTopProcessSensor(sensors, metrics, "top-process-disk-read", "TOP DISK READ PROCESS", "DataRate", "KB/s", "process", item => item.DiskReadKbPerSec, now, requirePositiveValue: true);
        AddTopProcessSensor(sensors, metrics, "top-process-disk-write", "TOP DISK WRITE PROCESS", "DataRate", "KB/s", "process", item => item.DiskWriteKbPerSec, now, requirePositiveValue: true);
        return sensors;
    }

    private void RefreshCpuMetrics(DateTimeOffset now)
    {
        var processStatsByPid = ReadCpuProcessStatsByPid();
        if (processStatsByPid.Count == 0)
        {
            _lastCpuSampleAt = now;
            return;
        }

        var intervalSeconds = Math.Max(0.2, (_lastCpuSampleAt.HasValue ? (now - _lastCpuSampleAt.Value).TotalSeconds : 1.0));
        var activePids = new HashSet<int>(processStatsByPid.Keys);
        foreach (var (pid, processStat) in processStatsByPid)
        {
            _previousByPid.TryGetValue(pid, out var previous);
            var state = GetOrCreateMetricsState(pid);
            var processName = processStat.Name;
            var displayName = processStat.WindowTitle ?? processName;
            var cpuPercent = 0f;
            if (processStat.CpuTotalTime100Ns.HasValue && previous?.CpuTotalTime100Ns is ulong previousCpuTotalTime100Ns)
            {
                var cpuDelta100Ns = NonNegativeDelta(processStat.CpuTotalTime100Ns.Value, previousCpuTotalTime100Ns);
                var interval100Ns = intervalSeconds * TimeSpan.TicksPerSecond;
                if (interval100Ns > 0d)
                {
                    cpuPercent = ClampTaskManagerPercent((float)(cpuDelta100Ns / interval100Ns * 100d));
                }
            }

            state.Name = processName;
            state.DisplayName = displayName;
            state.CpuPercent = cpuPercent;
            state.LastSeenAt = now;

            _previousByPid[pid] = new ProcessSample(
                pid,
                processName,
                displayName,
                previous?.IoTotals ?? default,
                processStat.CpuTotalTime100Ns);
        }

        foreach (var state in _metricsByPid.Values)
        {
            if (!activePids.Contains(state.Pid))
            {
                state.CpuPercent = 0f;
            }
        }

        _lastCpuSampleAt = now;
        PrunePreviousSamples(now);
    }

    private void RefreshMemoryMetrics(DateTimeOffset now)
    {
        var memoryMbByPid = ReadPrivateWorkingSetMbByPid();
        foreach (var (pid, memoryMb) in memoryMbByPid)
        {
            var state = GetOrCreateMetricsState(pid);
            state.MemoryMb = Math.Max(0f, memoryMb);
            state.LastSeenAt = now;
        }

        PrunePreviousSamples(now);
    }

    private void RefreshGpuMetrics(DateTimeOffset now)
    {
        var gpuByPid = ReadGpuUtilizationByPid();
        var activePids = new HashSet<int>(gpuByPid.Keys);
        foreach (var (pid, usage) in gpuByPid)
        {
            var state = GetOrCreateMetricsState(pid);
            state.GpuPercent = ClampPercent(usage);
            state.LastSeenAt = now;
        }

        foreach (var state in _metricsByPid.Values)
        {
            if (!activePids.Contains(state.Pid))
            {
                state.GpuPercent = 0f;
            }
        }

        PrunePreviousSamples(now);
    }

    private void RefreshIoMetrics(DateTimeOffset now)
    {
        var ioTotalsByPid = _ioReader.GetTotalsSnapshot();
        if (ioTotalsByPid.Count == 0)
        {
            _lastIoSampleAt = now;
            return;
        }

        var intervalSeconds = Math.Max(0.2, (_lastIoSampleAt.HasValue ? (now - _lastIoSampleAt.Value).TotalSeconds : 1.0));
        var activePids = new HashSet<int>(ioTotalsByPid.Keys);
        foreach (var (pid, currentIoTotals) in ioTotalsByPid)
        {
            _previousByPid.TryGetValue(pid, out var previous);
            var state = GetOrCreateMetricsState(pid);
            var netReadDelta = previous is null ? 0UL : NonNegativeDelta(currentIoTotals.DownloadBytes, previous.IoTotals.DownloadBytes);
            var netWriteDelta = previous is null ? 0UL : NonNegativeDelta(currentIoTotals.UploadBytes, previous.IoTotals.UploadBytes);
            var diskReadDelta = previous is null ? 0UL : NonNegativeDelta(currentIoTotals.DiskReadBytes, previous.IoTotals.DiskReadBytes);
            var diskWriteDelta = previous is null ? 0UL : NonNegativeDelta(currentIoTotals.DiskWriteBytes, previous.IoTotals.DiskWriteBytes);

            var downloadKbPerSec = (float)(netReadDelta / intervalSeconds / 1024.0);
            var uploadKbPerSec = (float)(netWriteDelta / intervalSeconds / 1024.0);
            var diskReadKbPerSec = (float)(diskReadDelta / intervalSeconds / 1024.0);
            var diskWriteKbPerSec = (float)(diskWriteDelta / intervalSeconds / 1024.0);

            state.DownloadKbPerSec = UpdateEma(_downloadEmaByPid, pid, Math.Max(0f, downloadKbPerSec));
            state.UploadKbPerSec = UpdateEma(_uploadEmaByPid, pid, Math.Max(0f, uploadKbPerSec));
            state.DiskReadKbPerSec = UpdateEma(_diskReadEmaByPid, pid, Math.Max(0f, diskReadKbPerSec));
            state.DiskWriteKbPerSec = UpdateEma(_diskWriteEmaByPid, pid, Math.Max(0f, diskWriteKbPerSec));
            state.LastSeenAt = now;

            _previousByPid[pid] = new ProcessSample(
                pid,
                state.Name,
                state.DisplayName,
                currentIoTotals,
                previous?.CpuTotalTime100Ns);
        }

        PruneEmaCache(_downloadEmaByPid, activePids);
        PruneEmaCache(_uploadEmaByPid, activePids);
        PruneEmaCache(_diskReadEmaByPid, activePids);
        PruneEmaCache(_diskWriteEmaByPid, activePids);
        _lastIoSampleAt = now;
        PrunePreviousSamples(now);
    }

    private static float UpdateEma(Dictionary<int, float> cache, int key, float sample)
    {
        if (!cache.TryGetValue(key, out var previous))
        {
            cache[key] = sample;
            return sample;
        }

        var next = ThroughputEmaAlpha * sample + (1f - ThroughputEmaAlpha) * previous;
        cache[key] = next;
        return next;
    }

    private static void PruneEmaCache(Dictionary<int, float> cache, IEnumerable<int> activeKeys)
    {
        var active = new HashSet<int>(activeKeys);
        var staleKeys = cache.Keys.Where(key => !active.Contains(key)).ToArray();
        foreach (var key in staleKeys)
        {
            cache.Remove(key);
        }
    }

    private static void AddTopProcessSensor(
        List<SensorReading> sensors,
        IReadOnlyList<ProcessMetrics> metrics,
        string id,
        string label,
        string type,
        string unit,
        string group,
        Func<ProcessMetrics, float> selector,
        DateTimeOffset now,
        bool requirePositiveValue = false)
    {
        var candidates = requirePositiveValue
            ? metrics.Where(item =>
            {
                var value = selector(item);
                return float.IsFinite(value) && value > 0f;
            })
            : metrics;

        var top = candidates
            .OrderByDescending(selector)
            .FirstOrDefault();
        if (top is null)
        {
            return;
        }

        sensors.Add(new SensorReading(
            $"process:{id}:{SanitizeId(top.Name)}-{top.Pid}",
            top.DisplayName,
            ProcessHardwareType,
            $"{label} ({top.DisplayName})",
            type,
            selector(top),
            null,
            null,
            unit,
            group,
            now));
    }

    private void PruneStaleMetrics(DateTimeOffset now)
    {
        var stalePids = _metricsByPid.Values
            .Where(state => now - state.LastSeenAt > StaleProcessRetention)
            .Select(state => state.Pid)
            .ToArray();
        foreach (var pid in stalePids)
        {
            _metricsByPid.Remove(pid);
            _previousByPid.Remove(pid);
        }

        PruneEmaCache(_downloadEmaByPid, _metricsByPid.Keys);
        PruneEmaCache(_uploadEmaByPid, _metricsByPid.Keys);
        PruneEmaCache(_diskReadEmaByPid, _metricsByPid.Keys);
        PruneEmaCache(_diskWriteEmaByPid, _metricsByPid.Keys);
    }

    private void PrunePreviousSamples(DateTimeOffset now)
    {
        var stalePids = _previousByPid
            .Keys
            .Where(pid => !_metricsByPid.TryGetValue(pid, out var state) || now - state.LastSeenAt > StaleProcessRetention)
            .ToArray();
        foreach (var pid in stalePids)
        {
            _previousByPid.Remove(pid);
        }
    }

    private ProcessMetricsState GetOrCreateMetricsState(int pid)
    {
        if (_metricsByPid.TryGetValue(pid, out var existing))
        {
            return existing;
        }

        var created = new ProcessMetricsState
        {
            Pid = pid,
            Name = $"PID {pid}",
            DisplayName = $"PID {pid}",
            LastSeenAt = DateTimeOffset.MinValue
        };
        _metricsByPid[pid] = created;
        return created;
    }

    private static Dictionary<int, CpuProcessStat> ReadCpuProcessStatsByPid()
    {
        var result = new Dictionary<int, CpuProcessStat>();
        foreach (var process in Process.GetProcesses())
        {
            try
            {
                using (process)
                {
                    if (process.HasExited)
                    {
                        continue;
                    }

                    var pid = process.Id;
                    if (!TryReadProcessSnapshot(pid, out var snapshot))
                    {
                        continue;
                    }

                    var processName = SafeProcessName(process, pid);
                    var title = SafeWindowTitle(process);
                    var windowTitle = string.IsNullOrWhiteSpace(title) ? null : title;
                    var cpuTotalTime100Ns = snapshot.HasCpuTotalTime ? (ulong?)snapshot.CpuTotalTime100Ns : null;
                    result[pid] = new CpuProcessStat(processName, windowTitle, cpuTotalTime100Ns);
                }
            }
            catch
            {
                // Some system/protected processes may deny access.
            }
        }
        return result;
    }

    private static Dictionary<int, float> ReadPrivateWorkingSetMbByPid()
    {
        var result = new Dictionary<int, float>();
        try
        {
            if (!PerformanceCounterCategory.Exists("Process"))
            {
                return result;
            }

            var category = new PerformanceCounterCategory("Process");
            foreach (var instanceName in category.GetInstanceNames())
            {
                if (string.Equals(instanceName, "_Total", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(instanceName, "Idle", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                using var pidCounter = new PerformanceCounter("Process", "ID Process", instanceName, true);
                var pid = (int)pidCounter.RawValue;
                if (pid <= 0)
                {
                    continue;
                }

                using var memoryCounter = new PerformanceCounter("Process", "Working Set - Private", instanceName, true);
                var privateWorkingSetBytes = memoryCounter.RawValue;
                if (privateWorkingSetBytes <= 0)
                {
                    continue;
                }

                result[pid] = (float)(privateWorkingSetBytes / 1024d / 1024d);
            }
        }
        catch
        {
            return result;
        }

        return result;
    }

    private static bool TryReadProcessSnapshot(int pid, out ProcessSnapshot snapshot)
    {
        snapshot = default;
        var handle = OpenProcess(ProcessQueryLimitedInformation | ProcessVmRead, false, pid);
        if (handle == IntPtr.Zero)
        {
            handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (handle == IntPtr.Zero)
            {
                return false;
            }
        }

        try
        {
            if (GetProcessTimes(handle, out _, out _, out var kernelTime, out var userTime))
            {
                snapshot.HasCpuTotalTime = true;
                snapshot.CpuTotalTime100Ns = FileTimeToUInt64(kernelTime) + FileTimeToUInt64(userTime);
            }

            var counters = new PROCESS_MEMORY_COUNTERS_EX
            {
                cb = (uint)Marshal.SizeOf<PROCESS_MEMORY_COUNTERS_EX>()
            };
            if (GetProcessMemoryInfo(handle, out counters, counters.cb))
            {
                snapshot.HasMemoryBytes = true;
                snapshot.MemoryBytes = counters.PrivateUsage != 0
                    ? (ulong)counters.PrivateUsage
                    : (ulong)counters.WorkingSetSize;
            }

            return snapshot.HasCpuTotalTime || snapshot.HasMemoryBytes;
        }
        finally
        {
            _ = CloseHandle(handle);
        }
    }

    private Dictionary<int, float> ReadGpuUtilizationByPid()
    {
        var preferredUsageByPid = new Dictionary<int, float>();
        var fallbackUsageByPid = new Dictionary<int, float>();
        var activeInstances = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (!PerformanceCounterCategory.Exists("GPU Engine"))
            {
                return fallbackUsageByPid;
            }

            var category = new PerformanceCounterCategory("GPU Engine");
            foreach (var instanceName in category.GetInstanceNames())
            {
                var pidMatch = Regex.Match(instanceName, @"pid_(\d+)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
                if (!pidMatch.Success || !int.TryParse(pidMatch.Groups[1].Value, out var pid))
                {
                    continue;
                }
                activeInstances.Add(instanceName);
                var counter = GetOrCreateGpuCounter(instanceName);
                var value = counter.NextValue();
                if (!float.IsFinite(value) || value <= 0f)
                {
                    continue;
                }

                fallbackUsageByPid[pid] = fallbackUsageByPid.TryGetValue(pid, out var existingFallback)
                    ? Math.Max(existingFallback, value)
                    : value;

                if (IsPreferredGpuEngine(instanceName))
                {
                    preferredUsageByPid[pid] = preferredUsageByPid.TryGetValue(pid, out var existingPreferred)
                        ? Math.Max(existingPreferred, value)
                        : value;
                }
            }
        }
        catch
        {
            return fallbackUsageByPid;
        }

        PruneGpuCounters(activeInstances);
        foreach (var (pid, value) in preferredUsageByPid)
        {
            fallbackUsageByPid[pid] = value;
        }

        return fallbackUsageByPid;
    }

    private static bool IsPreferredGpuEngine(string instanceName)
    {
        return instanceName.Contains("engtype_3D", StringComparison.OrdinalIgnoreCase);
    }

    private PerformanceCounter GetOrCreateGpuCounter(string instanceName)
    {
        if (_gpuCounterByInstance.TryGetValue(instanceName, out var existing))
        {
            return existing;
        }

        var created = new PerformanceCounter("GPU Engine", "Utilization Percentage", instanceName, true);
        _ = created.NextValue();
        _gpuCounterByInstance[instanceName] = created;
        return created;
    }

    private void PruneGpuCounters(HashSet<string> activeInstances)
    {
        var stale = _gpuCounterByInstance.Keys
            .Where(instance => !activeInstances.Contains(instance))
            .ToArray();
        foreach (var instance in stale)
        {
            if (_gpuCounterByInstance.Remove(instance, out var counter))
            {
                try
                {
                    counter.Dispose();
                }
                catch
                {
                    // Ignore dispose failures.
                }
            }
        }
    }

    private static string SafeWindowTitle(Process process)
    {
        try
        {
            return process.MainWindowTitle?.Trim() ?? string.Empty;
        }
        catch
        {
            return string.Empty;
        }
    }

    private static string SafeProcessName(Process process, int pid)
    {
        try
        {
            var processName = process.ProcessName?.Trim();
            return string.IsNullOrWhiteSpace(processName) ? $"PID {pid}" : processName;
        }
        catch
        {
            return $"PID {pid}";
        }
    }

    private static ulong FileTimeToUInt64(FILETIME fileTime)
    {
        return ((ulong)fileTime.dwHighDateTime << 32) | fileTime.dwLowDateTime;
    }

    private static ulong NonNegativeDelta(ulong current, ulong previous)
    {
        return current >= previous ? current - previous : 0UL;
    }

    private static float ClampPercent(float value)
    {
        if (!float.IsFinite(value))
        {
            return 0f;
        }

        return Math.Max(0f, Math.Min(100f, value));
    }

    private static float ClampTaskManagerPercent(float value)
    {
        if (!float.IsFinite(value))
        {
            return 0f;
        }

        return Math.Max(0f, Math.Min(100f, value));
    }

    private static string SanitizeId(string value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return "unknown";
        }

        var cleaned = Regex.Replace(value.Trim().ToLowerInvariant(), @"[^a-z0-9_\-\.]+", "-");
        return string.IsNullOrWhiteSpace(cleaned) ? "unknown" : cleaned;
    }

    public void Dispose()
    {
        Reset();
        _ioReader.Dispose();
    }

    private enum TopProcessMetricKind
    {
        Cpu,
        Memory,
        Gpu
    }

    private sealed record ProcessSample(
        int Pid,
        string Name,
        string DisplayName,
        EtwProcessIoReader.ProcessIoCounters IoTotals,
        ulong? CpuTotalTime100Ns);

    private sealed record ProcessMetrics(
        int Pid,
        string Name,
        string DisplayName,
        float MemoryMb,
        float CpuPercent,
        float GpuPercent,
        float DownloadKbPerSec,
        float UploadKbPerSec,
        float DiskReadKbPerSec,
        float DiskWriteKbPerSec);

    private sealed record CpuProcessStat(
        string Name,
        string? WindowTitle,
        ulong? CpuTotalTime100Ns);

    private sealed class ProcessMetricsState
    {
        public required int Pid { get; init; }
        public required string Name { get; set; }
        public required string DisplayName { get; set; }
        public float MemoryMb { get; set; }
        public float CpuPercent { get; set; }
        public float GpuPercent { get; set; }
        public float DownloadKbPerSec { get; set; }
        public float UploadKbPerSec { get; set; }
        public float DiskReadKbPerSec { get; set; }
        public float DiskWriteKbPerSec { get; set; }
        public DateTimeOffset LastSeenAt { get; set; }

        public ProcessMetrics ToMetrics()
        {
            return new ProcessMetrics(
                Pid,
                Name,
                DisplayName,
                MemoryMb,
                CpuPercent,
                GpuPercent,
                DownloadKbPerSec,
                UploadKbPerSec,
                DiskReadKbPerSec,
                DiskWriteKbPerSec);
        }
    }

    private struct ProcessSnapshot
    {
        public bool HasCpuTotalTime;
        public ulong CpuTotalTime100Ns;
        public bool HasMemoryBytes;
        public ulong MemoryBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_MEMORY_COUNTERS_EX
    {
        public uint cb;
        public uint PageFaultCount;
        public nuint PeakWorkingSetSize;
        public nuint WorkingSetSize;
        public nuint QuotaPeakPagedPoolUsage;
        public nuint QuotaPagedPoolUsage;
        public nuint QuotaPeakNonPagedPoolUsage;
        public nuint QuotaNonPagedPoolUsage;
        public nuint PagefileUsage;
        public nuint PeakPagefileUsage;
        public nuint PrivateUsage;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(
        IntPtr processHandle,
        out FILETIME creationTime,
        out FILETIME exitTime,
        out FILETIME kernelTime,
        out FILETIME userTime);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool GetProcessMemoryInfo(
        IntPtr processHandle,
        out PROCESS_MEMORY_COUNTERS_EX counters,
        uint size);

}
