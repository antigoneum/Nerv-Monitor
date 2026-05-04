using Microsoft.Diagnostics.Tracing.Parsers;
using Microsoft.Diagnostics.Tracing.Session;
using Microsoft.Extensions.Logging;

namespace RemoteSensorPanel.Services;

internal sealed class EtwProcessIoReader : IDisposable
{
    private static readonly TimeSpan RestartBackoff = TimeSpan.FromSeconds(3);
    private readonly object _sync = new();
    private readonly Dictionary<int, ProcessIoCounters> _totalsByPid = new();
    private readonly string _sessionName = $"RemoteSensorPanel-ProcessIo-{Environment.ProcessId}";
    private readonly ILogger? _logger;
    private Thread? _worker;
    private TraceEventSession? _session;
    private bool _started;
    private DateTimeOffset _nextStartAttemptAt = DateTimeOffset.MinValue;
    private string? _lastError;

    public EtwProcessIoReader()
    {
    }

    public EtwProcessIoReader(ILogger logger)
    {
        _logger = logger;
    }

    public string? LastError
    {
        get
        {
            lock (_sync)
            {
                return _lastError;
            }
        }
    }

    public IReadOnlyDictionary<int, ProcessIoCounters> GetTotalsSnapshot()
    {
        EnsureStarted();

        lock (_sync)
        {
            return new Dictionary<int, ProcessIoCounters>(_totalsByPid);
        }
    }

    public void Stop()
    {
        lock (_sync)
        {
            _session?.Dispose();
            _session = null;
            _started = false;
            _nextStartAttemptAt = DateTimeOffset.MinValue;
            _lastError = null;
            _totalsByPid.Clear();
        }
    }

    private void EnsureStarted()
    {
        lock (_sync)
        {
            if (_started || DateTimeOffset.UtcNow < _nextStartAttemptAt)
            {
                return;
            }

            _started = true;
            _worker = new Thread(ProcessLoop)
            {
                IsBackground = true,
                Name = "RemoteSensorPanel-EtwProcessIo"
            };
            _worker.Start();
        }
    }

    private void ProcessLoop()
    {
        try
        {
            if ((TraceEventSession.IsElevated() ?? false) == false)
            {
                MarkStopped("ETW requires administrator privileges.");
                return;
            }

            TraceEventSession.SetDebugPrivilege();

            using var session = new TraceEventSession(
                _sessionName,
                TraceEventSessionOptions.Create | TraceEventSessionOptions.NoPerProcessorBuffering)
            {
                StopOnDispose = true
            };
            session.BufferSizeMB = 1;
            session.BufferQuantumKB = 64;

            lock (_sync)
            {
                _session = session;
                _lastError = null;
                _nextStartAttemptAt = DateTimeOffset.MinValue;
            }

            session.EnableKernelProvider(
                KernelTraceEventParser.Keywords.NetworkTCPIP |
                KernelTraceEventParser.Keywords.DiskIO);

            session.Source.Kernel.TcpIpRecv += data => AddNetworkBytes(data.ProcessID, Math.Max(0, data.size), isUpload: false);
            session.Source.Kernel.TcpIpSend += data => AddNetworkBytes(data.ProcessID, Math.Max(0, data.size), isUpload: true);
            session.Source.Kernel.DiskIORead += data => AddDiskBytes(data.ProcessID, data.TransferSize, isWrite: false);
            session.Source.Kernel.DiskIOWrite += data => AddDiskBytes(data.ProcessID, data.TransferSize, isWrite: true);

            session.Source.Process();
            MarkStopped(null);
        }
        catch (Exception ex)
        {
            MarkStopped(ex.Message);
            _logger?.LogWarning(ex, "Unable to start or process ETW top-process IO stream.");
        }
    }

    private void MarkStopped(string? error)
    {
        lock (_sync)
        {
            _lastError = error;
            _session = null;
            _started = false;
            _nextStartAttemptAt = DateTimeOffset.UtcNow + RestartBackoff;
        }
    }

    private void AddNetworkBytes(int pid, int size, bool isUpload)
    {
        if (pid <= 0 || size <= 0)
        {
            return;
        }

        lock (_sync)
        {
            if (!_totalsByPid.TryGetValue(pid, out var counters))
            {
                counters = default;
            }

            counters = isUpload
                ? counters with { UploadBytes = counters.UploadBytes + (ulong)size }
                : counters with { DownloadBytes = counters.DownloadBytes + (ulong)size };
            _totalsByPid[pid] = counters;
        }
    }

    private void AddDiskBytes(int pid, int size, bool isWrite)
    {
        if (pid <= 0 || size <= 0)
        {
            return;
        }

        lock (_sync)
        {
            if (!_totalsByPid.TryGetValue(pid, out var counters))
            {
                counters = default;
            }

            counters = isWrite
                ? counters with { DiskWriteBytes = counters.DiskWriteBytes + (ulong)size }
                : counters with { DiskReadBytes = counters.DiskReadBytes + (ulong)size };
            _totalsByPid[pid] = counters;
        }
    }

    public void Dispose()
    {
        Stop();
    }

    internal readonly record struct ProcessIoCounters(
        ulong DownloadBytes,
        ulong UploadBytes,
        ulong DiskReadBytes,
        ulong DiskWriteBytes);
}
