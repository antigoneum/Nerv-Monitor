using System.Globalization;
using System.IO.MemoryMappedFiles;
using System.Text;
using RemoteSensorPanel.Models;

namespace RemoteSensorPanel.Services;

internal sealed class AfterburnerSensorReader
{
    private const uint ValidSignature = 0x4D41484D; // C literal 'MAHM'
    private const uint DeadSignature = 0xDEAD;
    private const uint FloatMaxBits = 0x7F7FFFFF;
    private const int MaxPath = 260;
    private static readonly Encoding TextEncoding = Encoding.Default;
    private static readonly string[] SharedMemoryNames =
    [
        "MAHMSharedMemory",
        "Global\\MAHMSharedMemory",
        "Local\\MAHMSharedMemory"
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

        error ??= "MSI Afterburner shared memory is unavailable.";
        return false;
    }

    private static IReadOnlyList<SensorReading> ReadSharedMemory(string name, DateTimeOffset now)
    {
        using var file = MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read);
        using var accessor = file.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);

        var signature = accessor.ReadUInt32(0);
        if (signature == DeadSignature)
        {
            throw new InvalidOperationException("MSI Afterburner shared memory is marked as dead.");
        }

        if (signature != ValidSignature)
        {
            throw new InvalidOperationException($"MSI Afterburner shared memory has invalid signature 0x{signature:X8}.");
        }

        var headerSize = accessor.ReadUInt32(8);
        var entryCount = accessor.ReadUInt32(12);
        var entrySize = accessor.ReadUInt32(16);
        var gpuCount = accessor.ReadUInt32(24);
        var gpuEntrySize = accessor.ReadUInt32(28);

        var gpuNames = ReadGpuNames(accessor, headerSize + entryCount * entrySize, gpuCount, gpuEntrySize);
        var readings = new List<SensorReading>();

        for (uint index = 0; index < entryCount; index++)
        {
            var offset = headerSize + index * entrySize;
            var sourceName = ReadString(accessor, offset);
            var sourceUnits = ReadString(accessor, offset + MaxPath);
            var localizedName = ReadString(accessor, offset + MaxPath * 2);
            var localizedUnits = ReadString(accessor, offset + MaxPath * 3);
            var value = accessor.ReadSingle((long)offset + MaxPath * 5);
            var min = accessor.ReadSingle((long)offset + MaxPath * 5 + 4);
            var max = accessor.ReadSingle((long)offset + MaxPath * 5 + 8);
            var gpuIndex = accessor.ReadUInt32((long)offset + MaxPath * 5 + 16);
            var sourceId = accessor.ReadUInt32((long)offset + MaxPath * 5 + 20);

            if (IsUnavailable(value))
            {
                continue;
            }

            var type = TypeFor(sourceId, sourceName);
            if (type is null)
            {
                continue;
            }

            var group = GroupFor(sourceId, gpuIndex, sourceName);
            var label = string.IsNullOrWhiteSpace(sourceName) ? localizedName : sourceName;
            var unit = NormalizeUnit(string.IsNullOrWhiteSpace(sourceUnits) ? localizedUnits : sourceUnits, type);
            var hardwareName = group == "gpu" && gpuNames.TryGetValue(gpuIndex, out var gpuName)
                ? gpuName
                : "MSI Afterburner";

            readings.Add(new SensorReading(
                $"afterburner:{sourceId:X}:{gpuIndex}:{index}",
                hardwareName,
                "MSIAfterburner",
                label,
                type,
                value,
                IsUnavailable(min) ? null : min,
                IsUnavailable(max) ? null : max,
                unit,
                group,
                now));
        }

        return readings
            .OrderBy(sensor => SensorMonitor.GroupRank(sensor.Group))
            .ThenBy(sensor => SensorMonitor.SensorTypeRank(sensor.Type))
            .ThenBy(sensor => sensor.Name)
            .ToArray();
    }

    private static IReadOnlyDictionary<uint, string> ReadGpuNames(
        MemoryMappedViewAccessor accessor,
        uint baseOffset,
        uint gpuCount,
        uint gpuEntrySize)
    {
        var gpus = new Dictionary<uint, string>();

        for (uint index = 0; index < gpuCount; index++)
        {
            var offset = baseOffset + index * gpuEntrySize;
            var family = ReadString(accessor, offset + MaxPath);
            var device = ReadString(accessor, offset + MaxPath * 2);
            var name = string.IsNullOrWhiteSpace(device) ? family : device;

            if (!string.IsNullOrWhiteSpace(name))
            {
                gpus[index] = name;
            }
        }

        return gpus;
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

    private static bool IsUnavailable(float value)
    {
        return BitConverter.SingleToUInt32Bits(value) == FloatMaxBits ||
            float.IsNaN(value) ||
            float.IsInfinity(value);
    }

    private static string? TypeFor(uint sourceId, string sourceName)
    {
        return sourceId switch
        {
            0x00000000 or 0x00000001 or 0x00000002 or 0x00000003 or
            0x00000080 or
            0x000000B0 or 0x000000B1 or 0x000000B2 or 0x000000B3 or
            0x000000C0 or 0x000000C1 or 0x000000C2 or 0x000000C3 or
            0x000000D0 or 0x000000D1 or 0x000000D2 or 0x000000D3 or
            0x000000E0 or 0x000000E1 or 0x000000E2 or 0x000000E3 => "Temperature",
            0x00000010 or 0x00000011 or 0x00000012 or 0x00000013 or 0x00000014 or 0x00000015 => "Fan",
            0x00000020 or 0x00000021 or 0x00000022 or 0x000000A0 => "Clock",
            0x00000030 or 0x00000031 or 0x00000032 or 0x00000033 or 0x00000034 or
            0x00000035 or 0x00000090 or 0x00000091 or 0x00000092 or 0x00000093 => "Load",
            0x00000040 or 0x00000041 or 0x00000042 or 0x00000043 => "Voltage",
            0x00000060 or 0x00000061 or 0x00000100 => "Power",
            _ when sourceName.Contains("clock", StringComparison.OrdinalIgnoreCase) => "Clock",
            _ when sourceName.Contains("frame time", StringComparison.OrdinalIgnoreCase) ||
                sourceName.Contains("frametime", StringComparison.OrdinalIgnoreCase) => "FrameTime",
            _ when sourceName.Contains("fps", StringComparison.OrdinalIgnoreCase) ||
                sourceName.Contains("framerate", StringComparison.OrdinalIgnoreCase) ||
                sourceName.Contains("frame rate", StringComparison.OrdinalIgnoreCase) => "FrameRate",
            _ when sourceName.Contains("usage", StringComparison.OrdinalIgnoreCase) => "Load",
            _ when sourceName.Contains("temperature", StringComparison.OrdinalIgnoreCase) => "Temperature",
            _ => null
        };
    }

    private static string GroupFor(uint sourceId, uint gpuIndex, string sourceName)
    {
        if (gpuIndex != 0xFFFFFFFF || sourceId < 0x00000080 || sourceName.Contains("GPU", StringComparison.OrdinalIgnoreCase))
        {
            return "gpu";
        }

        if (sourceId is 0x00000080 or 0x00000090 or 0x000000A0 or 0x00000100 ||
            sourceName.Contains("CPU", StringComparison.OrdinalIgnoreCase))
        {
            return "cpu";
        }

        if (sourceId is 0x00000091 or 0x00000092 or 0x00000093 ||
            sourceName.Contains("RAM", StringComparison.OrdinalIgnoreCase))
        {
            return "memory";
        }

        if (sourceName.Contains("FPS", StringComparison.OrdinalIgnoreCase) ||
            sourceName.Contains("frame", StringComparison.OrdinalIgnoreCase))
        {
            return "performance";
        }

        return "other";
    }

    private static string NormalizeUnit(string unit, string type)
    {
        if (!string.IsNullOrWhiteSpace(unit))
        {
            return unit.Replace("癈", "C", StringComparison.Ordinal);
        }

        return type switch
        {
            "Temperature" => "C",
            "Clock" => "MHz",
            "Load" => "%",
            "Fan" => "RPM",
            "Voltage" => "V",
            "Power" => "W",
            "FrameRate" => "FPS",
            "FrameTime" => "ms",
            _ => string.Empty
        };
    }
}
