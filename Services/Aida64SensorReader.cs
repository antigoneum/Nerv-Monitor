using System.Globalization;
using System.IO.MemoryMappedFiles;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using RemoteSensorPanel.Models;

namespace RemoteSensorPanel.Services;

internal sealed class Aida64SensorReader
{
    private const int MaxBufferBytes = 128 * 1024;
    private static readonly Regex SensorBlockPattern = new(
        @"<(?<tag>[A-Za-z0-9]+)>\s*<id>(?<id>.*?)</id>\s*<label>(?<label>.*?)</label>\s*<value>(?<value>.*?)</value>\s*</\k<tag>>",
        RegexOptions.Singleline | RegexOptions.CultureInvariant);
    private static readonly string[] SharedMemoryNames =
    [
        "AIDA64_SensorValues",
        "Global\\AIDA64_SensorValues",
        "Local\\AIDA64_SensorValues"
    ];

    public bool TryRead(DateTimeOffset now, out IReadOnlyList<SensorReading> sensors, out string? error)
    {
        sensors = Array.Empty<SensorReading>();
        error = null;

        string? fragment = null;
        var errors = new List<string>();

        foreach (var name in SharedMemoryNames)
        {
            try
            {
                fragment = ReadSharedMemory(name);
                if (!string.IsNullOrWhiteSpace(fragment))
                {
                    break;
                }
            }
            catch (FileNotFoundException)
            {
                errors.Add($"{name}: not found");
            }
            catch (UnauthorizedAccessException ex)
            {
                errors.Add($"{name}: access denied ({ex.Message})");
            }
            catch (Exception ex)
            {
                errors.Add($"{name}: {ex.Message}");
            }
        }

        if (string.IsNullOrWhiteSpace(fragment))
        {
            error = "AIDA64 shared memory is unavailable. Enable Preferences > Hardware Monitoring > External Applications > Shared Memory.";
            return false;
        }

        try
        {
            sensors = ParseFragment(fragment, now);
            if (sensors.Count == 0)
            {
                error = "AIDA64 shared memory was found, but no numeric sensor values were parsed.";
                return false;
            }

            return true;
        }
        catch (Exception ex)
        {
            error = $"AIDA64 shared memory parse failed: {ex.Message}";
            return false;
        }
    }

    private static string ReadSharedMemory(string name)
    {
        using var file = MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read);
        using var stream = file.CreateViewStream(0, 0, MemoryMappedFileAccess.Read);

        var bytes = new List<byte>(4096);
        for (var i = 0; i < MaxBufferBytes; i++)
        {
            var value = stream.ReadByte();
            if (value <= 0)
            {
                break;
            }

            bytes.Add((byte)value);
        }

        return Encoding.UTF8.GetString(bytes.ToArray()).Trim();
    }

    private static IReadOnlyList<SensorReading> ParseFragment(string fragment, DateTimeOffset now)
    {
        var readings = new List<SensorReading>();

        foreach (Match match in SensorBlockPattern.Matches(fragment))
        {
            var tag = Decode(match.Groups["tag"].Value);
            var id = Decode(match.Groups["id"].Value);
            var label = Decode(match.Groups["label"].Value);
            var rawValue = Decode(match.Groups["value"].Value);

            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(label) || string.IsNullOrWhiteSpace(rawValue))
            {
                continue;
            }

            var type = TypeFor(tag, id, label, rawValue);
            var unit = UnitFor(tag, id, label, rawValue, type);
            var value = ParseNumber(rawValue);

            if (!value.HasValue || type == "Text")
            {
                continue;
            }

            if (type == "NetworkRate")
            {
                value = NormalizeNetworkRate(value.Value, rawValue);
            }

            var group = GroupFor(id, label, type);
            readings.Add(new SensorReading(
                $"aida64:{id}",
                HardwareNameFor(group),
                "AIDA64",
                label,
                type,
                value,
                null,
                null,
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

    private static string Decode(string value)
    {
        return WebUtility.HtmlDecode(value).Trim();
    }

    private static string TypeFor(string tag, string id, string label, string rawValue)
    {
        var normalized = $"{tag} {id} {label} {rawValue}".ToUpperInvariant();

        if (IsNetworkRate(normalized))
        {
            return "NetworkRate";
        }

        if (normalized.Contains("FRAME TIME") || normalized.Contains("FRAMETIME"))
        {
            return "FrameTime";
        }

        if (normalized.Contains("FPS") || normalized.Contains("FRAMERATE") || normalized.Contains("FRAME RATE"))
        {
            return "FrameRate";
        }

        if (tag.Equals("temp", StringComparison.OrdinalIgnoreCase) || normalized.Contains("TEMP"))
        {
            return "Temperature";
        }

        if (tag.Equals("fan", StringComparison.OrdinalIgnoreCase) || normalized.Contains("FAN"))
        {
            return "Fan";
        }

        if (tag.Equals("volt", StringComparison.OrdinalIgnoreCase) || normalized.Contains("VOLT"))
        {
            return "Voltage";
        }

        if (tag.Equals("pwr", StringComparison.OrdinalIgnoreCase) || normalized.Contains("POWER") || normalized.Contains("PWR"))
        {
            return "Power";
        }

        if (normalized.Contains("CLK") || normalized.Contains("CLOCK"))
        {
            return "Clock";
        }

        if (normalized.Contains("UTI") || normalized.Contains("UTILIZATION") || normalized.Contains("LOAD"))
        {
            return "Load";
        }

        if (normalized.Contains("VOLUME") || normalized.Contains("AUDIO") || normalized.Contains("SOUND"))
        {
            return "Load";
        }

        if (normalized.Contains("USED") || normalized.Contains("FREE") || normalized.Contains("MEMORY"))
        {
            return "Data";
        }

        return "Text";
    }

    private static string UnitFor(string tag, string id, string label, string rawValue, string type)
    {
        return type switch
        {
            "Temperature" => "C",
            "Fan" => "RPM",
            "Voltage" => "V",
            "Power" => "W",
            "Clock" => "MHz",
            "Load" => "%",
            "NetworkRate" => "KB/s",
            "FrameRate" => "FPS",
            "FrameTime" => "ms",
            "Data" when id.Contains("MEM", StringComparison.OrdinalIgnoreCase) => "MB",
            _ => string.Empty
        };
    }

    private static string GroupFor(string id, string label, string type)
    {
        var normalized = $"{id} {label}".ToUpperInvariant();

        if (normalized.Contains("GPU") || normalized.Contains("VRAM") || normalized.Contains("VIDEO"))
        {
            return "gpu";
        }

        if (normalized.Contains("CPU") || normalized.Contains("CORE") || normalized.StartsWith("SCC-", StringComparison.Ordinal))
        {
            return "cpu";
        }

        if (normalized.Contains("MEM") || normalized.Contains("RAM"))
        {
            return "memory";
        }

        if (normalized.Contains("SSD") || normalized.Contains("HDD") || normalized.Contains("DRIVE") || normalized.Contains("DISK"))
        {
            return "storage";
        }

        if (type == "NetworkRate")
        {
            return "network";
        }

        if (type is "FrameRate" or "FrameTime")
        {
            return "performance";
        }

        if (type is "Fan" or "Voltage")
        {
            return "system";
        }

        return "other";
    }

    private static string HardwareNameFor(string group)
    {
        return group switch
        {
            "cpu" => "AIDA64 CPU",
            "gpu" => "AIDA64 GPU",
            "memory" => "AIDA64 Memory",
            "storage" => "AIDA64 Storage",
            "network" => "AIDA64 Network",
            "performance" => "AIDA64 Performance",
            "system" => "AIDA64 System",
            _ => "AIDA64"
        };
    }

    private static bool IsNetworkRate(string normalized)
    {
        var hasDirection = normalized.Contains("UPLOAD") ||
            normalized.Contains("DOWNLOAD") ||
            normalized.Contains("UP RATE") ||
            normalized.Contains("DOWN RATE") ||
            normalized.Contains("RECEIVE") ||
            normalized.Contains("RECEIVED") ||
            normalized.Contains("SEND") ||
            normalized.Contains("SENT") ||
            normalized.Contains("UPRATE") ||
            normalized.Contains("DNRATE") ||
            normalized.Contains("DLRATE");

        var hasNetworkHint = normalized.Contains("NETWORK") ||
            normalized.Contains("NIC") ||
            normalized.Contains("LAN") ||
            normalized.Contains("WLAN") ||
            normalized.Contains("/S") ||
            normalized.Contains("BPS");

        return hasDirection && hasNetworkHint;
    }

    private static float NormalizeNetworkRate(float value, string rawValue)
    {
        var normalized = rawValue.ToUpperInvariant().Replace(" ", string.Empty);

        if (normalized.Contains("GBPS") || normalized.Contains("GBIT/S"))
        {
            return value * 1024 * 1024 / 8;
        }

        if (normalized.Contains("MBPS") || normalized.Contains("MBIT/S"))
        {
            return value * 1024 / 8;
        }

        if (normalized.Contains("KBPS") || normalized.Contains("KBIT/S"))
        {
            return value / 8;
        }

        if (normalized.Contains("GB/S") || normalized.Contains("GIB/S"))
        {
            return value * 1024 * 1024;
        }

        if (normalized.Contains("MB/S") || normalized.Contains("MIB/S"))
        {
            return value * 1024;
        }

        if (normalized.Contains("B/S") && !normalized.Contains("KB/S") && !normalized.Contains("KIB/S"))
        {
            return value / 1024;
        }

        return value;
    }

    private static float? ParseNumber(string rawValue)
    {
        var match = Regex.Match(rawValue, @"-?\d+(?:[\.,]\d+)?");
        if (!match.Success)
        {
            return null;
        }

        var text = match.Value.Replace(',', '.');
        return float.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var value)
            ? value
            : null;
    }
}
