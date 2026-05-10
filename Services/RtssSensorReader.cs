using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using RemoteSensorPanel.Models;

namespace RemoteSensorPanel.Services;

internal sealed class RtssSensorReader
{
    private const uint ValidSignature = 0x52545353; // C literal 'RTSS'
    private const uint MinimumSupportedVersion = 0x00020000;
    private const int MaxPath = 260;
    private const int AppProcessIdOffset = 0;
    private const int AppNameOffset = 4;
    private const int AppTime0Offset = AppNameOffset + MaxPath + 4;
    private const int AppTime1Offset = AppTime0Offset + 4;
    private const int AppFramesOffset = AppTime1Offset + 4;
    private const int AppFrameTimeOffset = AppFramesOffset + 4;
    private static readonly Encoding TextEncoding = Encoding.Default;
    private static readonly string[] SharedMemoryNames =
    [
        "RTSSSharedMemoryV2",
        "Global\\RTSSSharedMemoryV2",
        "Local\\RTSSSharedMemoryV2"
    ];

    public bool TryRead(DateTimeOffset now, out IReadOnlyList<SensorReading> sensors, out string? error)
    {
        sensors = Array.Empty<SensorReading>();
        error = null;

        foreach (var name in SharedMemoryNames)
        {
            try
            {
                sensors = ReadSharedMemory(name, now);
                return true;
            }
            catch (FileNotFoundException)
            {
                error = $"{name}: not found";
            }
            catch (UnauthorizedAccessException ex)
            {
                error = $"{name}: access denied ({ex.Message})";
            }
            catch (Exception ex)
            {
                error = $"{name}: {ex.Message}";
            }
        }

        error ??= "RTSS shared memory is unavailable.";
        return false;
    }

    public bool TryProbe(out string? error)
    {
        error = null;

        foreach (var name in SharedMemoryNames)
        {
            try
            {
                ProbeSharedMemory(name);
                return true;
            }
            catch (FileNotFoundException)
            {
                error = $"{name}: not found";
            }
            catch (UnauthorizedAccessException ex)
            {
                error = $"{name}: access denied ({ex.Message})";
            }
            catch (Exception ex)
            {
                error = $"{name}: {ex.Message}";
            }
        }

        error ??= "RTSS shared memory is unavailable.";
        return false;
    }

    private static void ProbeSharedMemory(string name)
    {
        using var file = MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read);
        using var accessor = file.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);

        var signature = accessor.ReadUInt32(0);
        if (signature != ValidSignature)
        {
            throw new InvalidOperationException($"RTSS shared memory has invalid signature 0x{signature:X8}.");
        }

        var version = accessor.ReadUInt32(4);
        if (version < MinimumSupportedVersion)
        {
            throw new InvalidOperationException($"RTSS shared memory version 0x{version:X8} is unsupported.");
        }
    }

    private static IReadOnlyList<SensorReading> ReadSharedMemory(string name, DateTimeOffset now)
    {
        using var file = MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read);
        using var accessor = file.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);

        var signature = accessor.ReadUInt32(0);
        if (signature != ValidSignature)
        {
            throw new InvalidOperationException($"RTSS shared memory has invalid signature 0x{signature:X8}.");
        }

        var version = accessor.ReadUInt32(4);
        if (version < MinimumSupportedVersion)
        {
            throw new InvalidOperationException($"RTSS shared memory version 0x{version:X8} is unsupported.");
        }

        var appEntrySize = accessor.ReadUInt32(8);
        var appArrOffset = accessor.ReadUInt32(12);
        var appArrSize = accessor.ReadUInt32(16);
        if (appEntrySize < AppFrameTimeOffset + 4)
        {
            throw new InvalidOperationException($"RTSS app entry size {appEntrySize} is too small.");
        }

        var foregroundProcessId = GetForegroundProcessId();
        var selected = SelectAppEntry(accessor, appArrOffset, appArrSize, appEntrySize, foregroundProcessId);
        if (selected is null)
        {
            return BuildPlaceholderReadings(now);
        }

        var appName = string.IsNullOrWhiteSpace(selected.Value.Name) ? "RTSS Application" : selected.Value.Name;
        var fps = selected.Value.FrameTimeUs > 0 ? 1_000_000f / selected.Value.FrameTimeUs : CalculatePeriodFps(selected.Value);
        var frameTimeMs = selected.Value.FrameTimeUs > 0 ? selected.Value.FrameTimeUs / 1000f : CalculatePeriodFrameTimeMs(selected.Value);

        var readings = new List<SensorReading>();
        var hasFps = false;
        var hasFrameTime = false;
        if (float.IsFinite(fps) && fps >= 0)
        {
            readings.Add(new SensorReading(
                $"rtss:{selected.Value.ProcessId}:fps",
                appName,
                "RTSS",
                "RTSS FPS",
                "FrameRate",
                fps,
                null,
                null,
                "FPS",
                "performance",
                now));
            hasFps = true;
        }

        if (float.IsFinite(frameTimeMs) && frameTimeMs >= 0)
        {
            readings.Add(new SensorReading(
                $"rtss:{selected.Value.ProcessId}:frametime",
                appName,
                "RTSS",
                "RTSS Frame Time",
                "FrameTime",
                frameTimeMs,
                null,
                null,
                "ms",
                "performance",
                now));
            hasFrameTime = true;
        }

        if (!hasFps)
        {
            readings.Add(new SensorReading(
                $"rtss:{selected.Value.ProcessId}:fps",
                appName,
                "RTSS",
                "RTSS FPS",
                "FrameRate",
                null,
                null,
                null,
                "FPS",
                "performance",
                now));
        }

        if (!hasFrameTime)
        {
            readings.Add(new SensorReading(
                $"rtss:{selected.Value.ProcessId}:frametime",
                appName,
                "RTSS",
                "RTSS Frame Time",
                "FrameTime",
                null,
                null,
                null,
                "ms",
                "performance",
                now));
        }

        return readings;
    }

    private static RtssAppEntry? SelectAppEntry(
        MemoryMappedViewAccessor accessor,
        uint appArrOffset,
        uint appArrSize,
        uint appEntrySize,
        uint foregroundProcessId)
    {
        RtssAppEntry? fallback = null;
        var tick = unchecked((uint)Environment.TickCount);

        for (uint index = 0; index < appArrSize; index++)
        {
            var offset = appArrOffset + index * appEntrySize;
            var processId = accessor.ReadUInt32(offset + AppProcessIdOffset);
            if (processId == 0)
            {
                continue;
            }

            var time0 = accessor.ReadUInt32(offset + AppTime0Offset);
            var time1 = accessor.ReadUInt32(offset + AppTime1Offset);
            var frames = accessor.ReadUInt32(offset + AppFramesOffset);
            var frameTimeUs = accessor.ReadUInt32(offset + AppFrameTimeOffset);

            var entry = new RtssAppEntry(
                processId,
                ReadString(accessor, offset + AppNameOffset),
                time0,
                time1,
                frames,
                frameTimeUs);

            if (foregroundProcessId != 0 && processId == foregroundProcessId)
            {
                return entry;
            }

            if (fallback is null || IsMoreRecent(tick, entry, fallback.Value))
            {
                fallback = entry;
            }
        }

        return fallback;
    }

    private static bool IsMoreRecent(uint tick, RtssAppEntry candidate, RtssAppEntry current)
    {
        if (current.Time1 == 0)
        {
            return candidate.Time1 != 0;
        }
        if (candidate.Time1 == 0)
        {
            return false;
        }

        return unchecked(tick - candidate.Time1) < unchecked(tick - current.Time1);
    }

    private static IReadOnlyList<SensorReading> BuildPlaceholderReadings(DateTimeOffset now)
    {
        return
        [
            new SensorReading(
                "rtss:placeholder:fps",
                "RTSS Application",
                "RTSS",
                "RTSS FPS",
                "FrameRate",
                null,
                null,
                null,
                "FPS",
                "performance",
                now),
            new SensorReading(
                "rtss:placeholder:frametime",
                "RTSS Application",
                "RTSS",
                "RTSS Frame Time",
                "FrameTime",
                null,
                null,
                null,
                "ms",
                "performance",
                now)
        ];
    }

    private static float CalculatePeriodFps(RtssAppEntry entry)
    {
        var elapsed = unchecked(entry.Time1 - entry.Time0);
        return elapsed > 0 ? 1000f * entry.Frames / elapsed : float.NaN;
    }

    private static float CalculatePeriodFrameTimeMs(RtssAppEntry entry)
    {
        var fps = CalculatePeriodFps(entry);
        return fps > 0 ? 1000f / fps : float.NaN;
    }

    private static string ReadString(MemoryMappedViewAccessor accessor, uint offset)
    {
        var bytes = new byte[MaxPath];
        accessor.ReadArray(offset, bytes, 0, bytes.Length);
        var length = Array.IndexOf(bytes, (byte)0);
        if (length < 0)
        {
            length = bytes.Length;
        }

        return TextEncoding.GetString(bytes, 0, length).Trim();
    }

    private static uint GetForegroundProcessId()
    {
        var window = GetForegroundWindow();
        if (window == IntPtr.Zero)
        {
            return 0;
        }

        _ = GetWindowThreadProcessId(window, out var processId);
        return processId;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    private readonly record struct RtssAppEntry(
        uint ProcessId,
        string Name,
        uint Time0,
        uint Time1,
        uint Frames,
        uint FrameTimeUs);
}
