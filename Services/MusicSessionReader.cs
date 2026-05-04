using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using RemoteSensorPanel.Models;
using Windows.Media.Control;

namespace RemoteSensorPanel.Services;

internal sealed class MusicSessionReader
{
    private const string MusicHardwareType = "MediaSession";
    private static readonly string[] CloudMusicKeywords =
    [
        "cloudmusic",
        "netease",
        "music.163",
        "163music"
    ];

    public IReadOnlyList<SensorReading> Read(DateTimeOffset now)
    {
        try
        {
            var manager = GlobalSystemMediaTransportControlsSessionManager
                .RequestAsync()
                .AsTask()
                .GetAwaiter()
                .GetResult();
            if (manager is null)
            {
                return new[]
                {
                    NewTextSensor("diag", "DIAG", "MANAGER_NULL", "music-monitor", now)
                };
            }

            var sessions = manager.GetSessions()?.ToArray() ?? Array.Empty<GlobalSystemMediaTransportControlsSession>();
            if (TryReadCloudMusicSmtc(sessions, now, out var smtcSensors))
            {
                return smtcSensors;
            }

            if (TryReadCloudMusicWindowTitle(now, out var titleSensors))
            {
                return titleSensors;
            }

            var sensors = new List<SensorReading>(BuildSessionDebugSensors(sessions, now))
            {
                NewTextSensor("diag", "DIAG", sessions.Length == 0 ? "NO_SESSIONS" : "NO_CLOUDMUSIC_MATCH", "music-monitor", now),
                new SensorReading(
                    "music:session-count",
                    "music-monitor",
                    MusicHardwareType,
                    "SESSION COUNT",
                    "Data",
                    sessions.Length,
                    null,
                    null,
                    "count",
                    "music",
                    now)
            };
            return sensors;
        }
        catch (Exception ex)
        {
            return new[]
            {
                NewTextSensor("diag-error", "DIAG ERROR", $"{ex.GetType().Name}: {ex.Message}", "music-monitor", now)
            };
        }
    }

    private static bool TryReadCloudMusicSmtc(
        IReadOnlyList<GlobalSystemMediaTransportControlsSession> sessions,
        DateTimeOffset now,
        out IReadOnlyList<SensorReading> sensors)
    {
        sensors = Array.Empty<SensorReading>();
        var session = sessions.FirstOrDefault(IsCloudMusicSession);
        if (session is null)
        {
            return false;
        }

        var sourceApp = session.SourceAppUserModelId ?? "unknown";
        var playback = session.GetPlaybackInfo();
        var status = playback?.PlaybackStatus;
        var statusCode = status is null ? (float?)null : (float)(int)status.Value;
        var statusText = status?.ToString() ?? "Unknown";

        var timeline = session.GetTimelineProperties();
        var positionSec = (float)Math.Max(0, timeline.Position.TotalSeconds);
        var durationSec = (float)Math.Max(0, (timeline.EndTime - timeline.StartTime).TotalSeconds);

        var media = session
            .TryGetMediaPropertiesAsync()
            .AsTask()
            .GetAwaiter()
            .GetResult();

        var title = string.IsNullOrWhiteSpace(media?.Title) ? "--" : media.Title;
        var artist = string.IsNullOrWhiteSpace(media?.Artist) ? "--" : media.Artist;
        var album = string.IsNullOrWhiteSpace(media?.AlbumTitle) ? "--" : media.AlbumTitle;

        sensors = BuildSensors(
            sourceApp,
            title,
            artist,
            album,
            statusCode,
            statusText,
            positionSec,
            durationSec,
            sessions.Count,
            now);
        return true;
    }

    private static bool TryReadCloudMusicWindowTitle(DateTimeOffset now, out IReadOnlyList<SensorReading> sensors)
    {
        sensors = Array.Empty<SensorReading>();
        if (!TryGetCloudMusicTrackFromWindowTitle(out var title, out var artist))
        {
            return false;
        }

        sensors = BuildSensors(
            "cloudmusic",
            title,
            artist,
            "--",
            null,
            "WindowTitle",
            null,
            null,
            0,
            now);
        return true;
    }

    private static SensorReading[] BuildSensors(
        string sourceApp,
        string title,
        string artist,
        string album,
        float? statusCode,
        string statusText,
        float? positionSec,
        float? durationSec,
        int sessionCount,
        DateTimeOffset now)
    {
        return
        [
            NewTextSensor("title", "TRACK", title, sourceApp, now),
            NewTextSensor("artist", "ARTIST", artist, sourceApp, now),
            NewTextSensor("album", "ALBUM", album, sourceApp, now),
            NewTextSensor("source-app", "SOURCE APP", sourceApp, sourceApp, now),
            new SensorReading(
                "music:playback-state",
                sourceApp,
                MusicHardwareType,
                "PLAYBACK STATE",
                "State",
                statusCode,
                null,
                null,
                statusText,
                "music",
                now),
            new SensorReading(
                "music:position",
                sourceApp,
                MusicHardwareType,
                "POSITION",
                "Time",
                positionSec,
                null,
                null,
                "s",
                "music",
                now),
            new SensorReading(
                "music:duration",
                sourceApp,
                MusicHardwareType,
                "DURATION",
                "Time",
                durationSec,
                null,
                null,
                "s",
                "music",
                now),
            new SensorReading(
                "music:session-count",
                sourceApp,
                MusicHardwareType,
                "SESSION COUNT",
                "Data",
                sessionCount,
                null,
                null,
                "count",
                "music",
                now)
        ];
    }

    private static bool TryGetCloudMusicTrackFromWindowTitle(out string title, out string artist)
    {
        title = "--";
        artist = "--";

        var bestTitle = string.Empty;
        var cloudMusicProcesses = Process.GetProcessesByName("cloudmusic");
        foreach (var process in cloudMusicProcesses.OrderByDescending(p => p.Id))
        {
            foreach (var hwnd in EnumerateWindowsForProcess(process.Id))
            {
                var className = GetClassName(hwnd);
                if (!IsCloudMusicWindowClass(className))
                {
                    continue;
                }

                var windowTitle = GetWindowText(hwnd);
                if (TryParseWindowTitle(windowTitle, out var parsedTitle, out var parsedArtist))
                {
                    title = parsedTitle;
                    artist = parsedArtist;
                    return true;
                }

                if (string.IsNullOrWhiteSpace(bestTitle) &&
                    !string.IsNullOrWhiteSpace(windowTitle) &&
                    !IsIgnoredWindowTitle(windowTitle))
                {
                    bestTitle = windowTitle;
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(bestTitle))
        {
            title = bestTitle;
            artist = "--";
            return true;
        }

        return false;
    }

    private static IEnumerable<nint> EnumerateWindowsForProcess(int processId)
    {
        var handles = new List<nint>();
        EnumWindows((hwnd, lParam) =>
        {
            _ = GetWindowThreadProcessId(hwnd, out var windowProcessId);
            if (windowProcessId == (uint)processId)
            {
                handles.Add(hwnd);
            }

            return true;
        }, nint.Zero);
        return handles;
    }

    private static bool TryParseWindowTitle(string windowTitle, out string title, out string artist)
    {
        title = "--";
        artist = "--";
        if (string.IsNullOrWhiteSpace(windowTitle) || IsIgnoredWindowTitle(windowTitle))
        {
            return false;
        }

        var separators = new[] { " - ", " – ", " — " };
        foreach (var separator in separators)
        {
            var index = windowTitle.IndexOf(separator, StringComparison.Ordinal);
            if (index <= 0 || index >= windowTitle.Length - separator.Length)
            {
                continue;
            }

            title = windowTitle[..index].Trim();
            artist = windowTitle[(index + separator.Length)..].Trim();
            if (!string.IsNullOrWhiteSpace(title))
            {
                if (string.IsNullOrWhiteSpace(artist))
                {
                    artist = "--";
                }

                return true;
            }
        }

        title = windowTitle.Trim();
        return !string.IsNullOrWhiteSpace(title);
    }

    private static bool IsIgnoredWindowTitle(string title)
    {
        return title.Equals("N/A", StringComparison.OrdinalIgnoreCase) ||
               title.Equals("DesktopLyrics", StringComparison.OrdinalIgnoreCase) ||
               title.Equals("桌面歌词", StringComparison.OrdinalIgnoreCase) ||
               title.Equals("迷你播放器", StringComparison.OrdinalIgnoreCase) ||
               title.Equals("Default IME", StringComparison.OrdinalIgnoreCase) ||
               title.Equals("MSCTFIME UI", StringComparison.OrdinalIgnoreCase) ||
               title.StartsWith("GDI+ Window", StringComparison.OrdinalIgnoreCase) ||
               title.StartsWith("Chrome Legacy Window", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsCloudMusicWindowClass(string className)
    {
        return className.Equals("OrpheusBrowserHost", StringComparison.OrdinalIgnoreCase) ||
               className.Equals("icon", StringComparison.OrdinalIgnoreCase) ||
               className.StartsWith("Chrome_WidgetWin_", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsCloudMusicSession(GlobalSystemMediaTransportControlsSession session)
    {
        var appId = session.SourceAppUserModelId ?? string.Empty;
        return CloudMusicKeywords.Any(keyword => appId.Contains(keyword, StringComparison.OrdinalIgnoreCase));
    }

    private static IReadOnlyList<SensorReading> BuildSessionDebugSensors(
        IReadOnlyList<GlobalSystemMediaTransportControlsSession> sessions,
        DateTimeOffset now)
    {
        var sensors = new List<SensorReading>(Math.Min(6, sessions.Count));
        var count = 0;
        foreach (var session in sessions)
        {
            var appId = string.IsNullOrWhiteSpace(session.SourceAppUserModelId)
                ? "unknown"
                : session.SourceAppUserModelId!;
            sensors.Add(NewTextSensor($"session-app-{count + 1}", $"SESSION APP {count + 1}", appId, appId, now));
            count++;
            if (count >= 6)
            {
                break;
            }
        }

        return sensors;
    }

    private static SensorReading NewTextSensor(string key, string label, string text, string sourceApp, DateTimeOffset now)
    {
        return new SensorReading(
            $"music:{key}",
            sourceApp,
            MusicHardwareType,
            $"{label} ({text})",
            "Text",
            null,
            null,
            null,
            string.Empty,
            "music",
            now);
    }

    private static string GetWindowText(nint hwnd)
    {
        var builder = new StringBuilder(512);
        _ = GetWindowText(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    private static string GetClassName(nint hwnd)
    {
        var builder = new StringBuilder(256);
        _ = GetClassName(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc enumProc, nint lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint hwnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(nint hwnd, StringBuilder className, int maxCount);

    private delegate bool EnumWindowsProc(nint hwnd, nint lParam);
}
