import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { motion } from "framer-motion";
import {
  Button,
  Card,
  DataGrid,
  Divider,
  SegmentDisplay,
  TerminalDisplay,
  TargetingContainer
} from "@mdrbx/nerv-ui";
import "./styles.css";

const tracePointLimit = 100;
const CPU_POWER_MAX = 200;
const GPU_POWER_MAX = 300;
const FREE_MEMORY_MAX_MB = 48 * 1024;
const FREE_VRAM_MAX_MB = 12 * 1024;
const FREE_C_DRIVE_MAX_GB = 2 * 1024;
const surveillanceVideoSrc = "https://mdrbx.github.io/nerv-ui/media/ui.mp4";
const RELAY_TYPE_SPEED_MS = 8;
const RELAY_LINE_DELAY_MS = 100;
const MAGI_CYCLE_MS = 180000;
const MAGI_STANDBY_MAX_MS = 5000;
const MAGI_COMPUTING_MAX_MS = 10000;
const MAGI_COMPUTING_REJECT_DELAY_MS = 1000;

const metricSpecs = [
  { key: "cpuTemp", id: "CPU-01", name: "CPU TEMP", max: 100, unit: "C", color: "orange" },
  { key: "gpuTemp", id: "GPU-01", name: "GPU TEMP", max: 100, unit: "C", color: "green" },
  { key: "cpuClock", id: "CPU-FQ", name: "CPU FREQ", max: 6000, unit: "MHz", color: "cyan" },
  { key: "gpuClock", id: "GPU-FQ", name: "GPU FREQ", max: 3000, unit: "MHz", color: "magenta" },
  { key: "memoryClock", id: "MEM-FQ", name: "MEMORY FREQ", max: 8000, unit: "MHz", color: "red" }
];

function App() {
  const fixedLayoutWidth = 2340;
  const fixedLayoutHeight = 1080;
  const [snapshot, setSnapshot] = useState(makeOfflineSnapshot("Waiting for backend"));
  const [topProcessEnabled, setTopProcessEnabled] = useState(false);
  const [topProcessPending, setTopProcessPending] = useState(false);
  const [clockSeconds, setClockSeconds] = useState(0);
  const [viewportSize, setViewportSize] = useState({
    width: window.innerWidth || fixedLayoutWidth,
    height: window.innerHeight || fixedLayoutHeight
  });
  const [relayLogLines, setRelayLogLines] = useState([]);
  const [relayTypedLines, setRelayTypedLines] = useState([]);
  const [relayTypeQueue, setRelayTypeQueue] = useState([]);
  const [relayTypingLine, setRelayTypingLine] = useState(null);
  const [relayTypingCharCount, setRelayTypingCharCount] = useState(0);
  const [magiVotes, setMagiVotes] = useState([
    { name: "MELCHIOR-1", status: "idle" },
    { name: "BALTHASAR-2", status: "idle" },
    { name: "CASPER-3", status: "idle" }
  ]);
  const magiCycleRef = useRef({
    cycleStartMs: Date.now(),
    holdRejected: false,
    phases: makeMagiCyclePhases(),
    rejectedSinceMs: makeMagiRejectedSinceState()
  });
  const [traceHistory, setTraceHistory] = useState({
    thermal: [],
    network: [],
    frame: [],
    fans: [],
    ssd: [],
    usage: []
  });
  const traceHistoryRef = useRef({
    thermal: [],
    network: [],
    frame: [],
    fans: [],
    ssd: [],
    usage: []
  });
  const snapshotUpdatedAtRef = useRef(snapshot.updatedAt);
  const wakeLockRef = useRef(null);
  const wakeLockRetryBoundRef = useRef(false);
  const toggleFullscreen = useCallback(async () => {
    const doc = document;
    const root = doc.documentElement;
    const currentFullscreenElement = doc.fullscreenElement || doc.webkitFullscreenElement;

    try {
      if (currentFullscreenElement) {
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
          return;
        }
        if (doc.webkitExitFullscreen) {
          doc.webkitExitFullscreen();
        }
        return;
      }

      if (root.requestFullscreen) {
        await root.requestFullscreen();
        return;
      }
      if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      }
    } catch {
      // Ignore fullscreen errors (for example, unsupported environments).
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/sensors", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json();
      const sensors = normalizeSensors(payload.sensors || []);
      setSnapshot(sensors.length ? { ...payload, sensors, error: null } : makeOfflineSnapshot(payload.error || "No sensor data"));
    } catch (error) {
      setSnapshot(makeOfflineSnapshot(error.message));
    }
  }, []);

  const refreshTopProcessEnabled = useCallback(async () => {
    try {
      const response = await fetch("/api/top-process/enabled", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json();
      setTopProcessEnabled(Boolean(payload.enabled));
    } catch {
      const persisted = window.localStorage.getItem("top-process-enabled");
      if (persisted != null) {
        setTopProcessEnabled(persisted === "true");
      }
    }
  }, []);

  const toggleTopProcess = useCallback(async () => {
    if (topProcessPending) {
      return;
    }

    const nextEnabled = !topProcessEnabled;
    setTopProcessPending(true);
    setTopProcessEnabled(nextEnabled);
    window.localStorage.setItem("top-process-enabled", String(nextEnabled));

    try {
      const response = await fetch("/api/top-process/enabled", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ enabled: nextEnabled })
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json();
      const confirmed = Boolean(payload.enabled);
      setTopProcessEnabled(confirmed);
      window.localStorage.setItem("top-process-enabled", String(confirmed));
    } catch {
      setTopProcessEnabled((current) => !current);
      window.localStorage.setItem("top-process-enabled", String(!nextEnabled));
    } finally {
      setTopProcessPending(false);
    }
  }, [topProcessEnabled, topProcessPending]);

  const requestWakeLock = useCallback(async () => {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") {
      return;
    }

    try {
      if (wakeLockRef.current) {
        return;
      }

      const sentinel = await navigator.wakeLock.request("screen");
      wakeLockRef.current = sentinel;
      sentinel.addEventListener("release", () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
        }
      });
    } catch {
      // Ignore wake lock failures. Android Chrome may reject until a user gesture.
    }
  }, []);

  useEffect(() => {
    refreshTopProcessEnabled();
    refresh();
    const refreshTimer = window.setInterval(refresh, 1000);
    const clockTimer = window.setInterval(() => {
      const now = new Date();
      setClockSeconds(now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds());
    }, 1000);
    const traceBackfillTimer = window.setInterval(() => {
      const snapshotTime = Date.parse(snapshotUpdatedAtRef.current || "");
      const lastTraceTime = Date.parse(traceHistoryRef.current.thermal.at(-1)?.time || "");
      const now = Date.now();
      if (!Number.isFinite(snapshotTime) || !Number.isFinite(lastTraceTime)) {
        return;
      }

      if (now - snapshotTime < 1000 || now - lastTraceTime < 1000) {
        return;
      }

      setTraceHistory((history) => duplicateLastTraceTick(history, new Date(now).toISOString()));
    }, 1000);

    return () => {
      window.clearInterval(refreshTimer);
      window.clearInterval(clockTimer);
      window.clearInterval(traceBackfillTimer);
    };
  }, [refresh, refreshTopProcessEnabled]);

  useEffect(() => {
    const handleResize = () => {
      setViewportSize({
        width: window.innerWidth || fixedLayoutWidth,
        height: window.innerHeight || fixedLayoutHeight
      });
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
    };
  }, []);

  useEffect(() => {
    requestWakeLock();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        requestWakeLock();
      }
    };

    const handleFirstInteraction = () => {
      requestWakeLock();
      window.removeEventListener("pointerdown", handleFirstInteraction);
      window.removeEventListener("touchstart", handleFirstInteraction);
      wakeLockRetryBoundRef.current = false;
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    if (!wakeLockRetryBoundRef.current) {
      window.addEventListener("pointerdown", handleFirstInteraction, { passive: true });
      window.addEventListener("touchstart", handleFirstInteraction, { passive: true });
      wakeLockRetryBoundRef.current = true;
    }

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (wakeLockRetryBoundRef.current) {
        window.removeEventListener("pointerdown", handleFirstInteraction);
        window.removeEventListener("touchstart", handleFirstInteraction);
        wakeLockRetryBoundRef.current = false;
      }
      const releaseWakeLock = wakeLockRef.current?.release?.bind(wakeLockRef.current);
      wakeLockRef.current = null;
      releaseWakeLock?.().catch(() => {});
    };
  }, [requestWakeLock]);

  const sensors = snapshot.sensors || [];
  const metrics = useMemo(() => buildMetrics(sensors), [sensors]);
  const values = metricSpecs.map((spec) => percent(metrics[spec.key].value, spec.max));
  const isWarning = magiVotes.some((vote) => vote.status === "rejected");
  const majorFrameBorder = isWarning ? "border-alert-red" : "border-nerv-orange/45";
  const sectionDivider = isWarning ? "border-alert-red/60" : "border-nerv-mid-gray/70";
  const operationsLog = useMemo(
    () => buildOperationsLog(sensors, snapshot, topProcessEnabled),
    [sensors, snapshot, topProcessEnabled]
  );
  const relayDisplayLines = useMemo(() => {
    if (!relayTypingLine) {
      return relayTypedLines;
    }
    return [...relayTypedLines, sliceRelayLineVisible(relayTypingLine, relayTypingCharCount)];
  }, [relayTypedLines, relayTypingLine, relayTypingCharCount]);
  const liveChannelCount = snapshot.sensorCount || sensors.length;
  const phaseRows = useMemo(() => buildPhaseRows(metrics, snapshot), [metrics, snapshot]);
  const connectivityChecks = snapshot.connectivityChecks || [];
  const casperStatus = useMemo(
    () => casperInternetStatus(connectivityChecks, snapshot.googleReachable),
    [connectivityChecks, snapshot.googleReachable]
  );
  const melchiorStatus = useMemo(
    () => melchiorPowerStatus(metrics, CPU_POWER_MAX, GPU_POWER_MAX),
    [metrics.cpuPower.value, metrics.gpuPower.value]
  );
  const balthasarStatus = useMemo(() => balthasarTemperatureAlertStatus(sensors, 85), [sensors]);
  const magiRawVerdicts = useMemo(
    () => ({
      melchior: magiVerdictStatus(melchiorStatus),
      balthasar: magiVerdictStatus(balthasarStatus),
      casper: magiVerdictStatus(casperStatus)
    }),
    [melchiorStatus, balthasarStatus, casperStatus]
  );
  const networkTraceMax = useMemo(() => dynamicTraceMax(traceHistory.network, 64), [traceHistory.network]);
  const frameTraceMax = useMemo(() => dynamicTraceMax(traceHistory.frame, 60, ["a"]), [traceHistory.frame]);
  const fanSensors = useMemo(() => pickFanSensors(sensors), [sensors]);
  const fanTraceMax = useMemo(() => dynamicTraceMax(traceHistory.fans, 1500, ["a", "b"]), [traceHistory.fans]);
  const ssdSensors = useMemo(() => pickSsdTemperatureSensors(sensors), [sensors]);
  const layoutScale = Math.min(
    viewportSize.width / fixedLayoutWidth,
    viewportSize.height / fixedLayoutHeight
  );
  const relayStateRef = useRef({
    cpuTempHot: false,
    gpuTempHot: false,
    cpuPowerHigh: false,
    gpuPowerHigh: false,
    topProcessEnabled: false,
    nodeReachable: {},
    magi: {
      melchior: "idle",
      balthasar: "idle",
      casper: "idle"
    }
  });

  useEffect(() => {
    setTraceHistory((history) => ({
      thermal: appendTraceSample(history.thermal, {
        time: snapshot.updatedAt,
        a: finiteOrNull(metrics.cpuTemp.value),
        b: finiteOrNull(metrics.gpuTemp.value)
      }),
      network: appendTraceSample(history.network, {
        time: snapshot.updatedAt,
        a: finiteOrNull(metrics.networkUp.value),
        b: finiteOrNull(metrics.networkDown.value)
      }),
      frame: appendTraceSample(history.frame, {
        time: snapshot.updatedAt,
        a: finiteOrNull(metrics.fps.value),
        b: finiteOrNull(metrics.frameTime.value)
      }),
      fans: appendTraceSample(history.fans, {
        time: snapshot.updatedAt,
        a: finiteOrNull(fanSensors[0]?.value),
        b: finiteOrNull(fanSensors[1]?.value)
      }),
      ssd: appendTraceSample(history.ssd, {
        time: snapshot.updatedAt,
        a: finiteOrNull(ssdSensors[0]?.value),
        b: finiteOrNull(ssdSensors[1]?.value)
      }),
      usage: appendTraceSample(history.usage, {
        time: snapshot.updatedAt,
        a: finiteOrNull(metrics.memory.value),
        b: finiteOrNull(metrics.vramUsage.value)
      })
    }));
  }, [
    snapshot.updatedAt,
    metrics.cpuTemp.value,
    metrics.gpuTemp.value,
    metrics.networkUp.value,
    metrics.networkDown.value,
    metrics.memory.value,
    metrics.vramUsage.value,
    metrics.fps.value,
    metrics.frameTime.value,
    fanSensors,
    ssdSensors
  ]);

  useEffect(() => {
    traceHistoryRef.current = traceHistory;
  }, [traceHistory]);

  useEffect(() => {
    snapshotUpdatedAtRef.current = snapshot.updatedAt;
  }, [snapshot.updatedAt]);

  useEffect(() => {
    const now = Date.now();
    const cycle = magiCycleRef.current;
    const verdicts = magiRawVerdicts;
    const anyRejected = Object.values(verdicts).some((status) => status === "rejected");
    const hasRejectedDisplay = (statuses) => Object.values(statuses).some((status) => status === "rejected");
    let displayStatuses;

    if (cycle.holdRejected) {
      if (anyRejected) {
        displayStatuses = verdicts;
      } else {
        cycle.holdRejected = false;
        cycle.cycleStartMs = now;
        cycle.phases = makeMagiCyclePhases();
        cycle.rejectedSinceMs = makeMagiRejectedSinceState();
        displayStatuses = resolveMagiCycleStatuses(0, cycle.phases, verdicts, cycle.rejectedSinceMs, now);
      }
    } else {
      const previousCycleIndex = Math.floor((now - cycle.cycleStartMs) / MAGI_CYCLE_MS);
      if (previousCycleIndex > 0) {
        cycle.cycleStartMs += previousCycleIndex * MAGI_CYCLE_MS;
        cycle.phases = makeMagiCyclePhases();
        cycle.rejectedSinceMs = makeMagiRejectedSinceState();
      }
      const cycleElapsed = (now - cycle.cycleStartMs) % MAGI_CYCLE_MS;
      displayStatuses = resolveMagiCycleStatuses(cycleElapsed, cycle.phases, verdicts, cycle.rejectedSinceMs, now);
      if (hasRejectedDisplay(displayStatuses)) {
        cycle.holdRejected = true;
      }
    }

    setMagiVotes([
      { name: "MELCHIOR-1", status: displayStatuses.melchior },
      { name: "BALTHASAR-2", status: displayStatuses.balthasar },
      { name: "CASPER-3", status: displayStatuses.casper }
    ]);
  }, [clockSeconds, magiRawVerdicts]);

  useEffect(() => {
    const now = snapshot.updatedAt || new Date().toISOString();
    const newLines = [];
    const state = relayStateRef.current;
    const cpuTemp = metrics.cpuTemp.value;
    const gpuTemp = metrics.gpuTemp.value;
    const cpuPower = metrics.cpuPower.value;
    const gpuPower = metrics.gpuPower.value;
    const cpuTempHot = Number.isFinite(cpuTemp) && cpuTemp > 85;
    const gpuTempHot = Number.isFinite(gpuTemp) && gpuTemp > 85;
    const cpuPowerHigh = Number.isFinite(cpuPower) && cpuPower > CPU_POWER_MAX * 0.8;
    const gpuPowerHigh = Number.isFinite(gpuPower) && gpuPower > GPU_POWER_MAX * 0.8;

    if (cpuTempHot !== state.cpuTempHot) {
      if (cpuTempHot) {
        newLines.push(formatRelayDmesgLine(
          "warn",
          "balthasar",
          `CPU temp warning: ${formatValue(cpuTemp, "C")} exceeds 85°C threshold`,
          now
        ));
      }
      state.cpuTempHot = cpuTempHot;
    }

    if (gpuTempHot !== state.gpuTempHot) {
      if (gpuTempHot) {
        newLines.push(formatRelayDmesgLine(
          "warn",
          "balthasar",
          `GPU temp warning: ${formatValue(gpuTemp, "C")} exceeds 85°C threshold`,
          now
        ));
      }
      state.gpuTempHot = gpuTempHot;
    }

    if (cpuPowerHigh !== state.cpuPowerHigh) {
      if (cpuPowerHigh) {
        newLines.push(formatRelayDmesgLine(
          "warn",
          "melchior",
          `CPU power high: ${formatValue(cpuPower, "W")} exceeds 80% budget`,
          now
        ));
      }
      state.cpuPowerHigh = cpuPowerHigh;
    }

    if (gpuPowerHigh !== state.gpuPowerHigh) {
      if (gpuPowerHigh) {
        newLines.push(formatRelayDmesgLine(
          "warn",
          "melchior",
          `GPU power high: ${formatValue(gpuPower, "W")} exceeds 80% budget`,
          now
        ));
      }
      state.gpuPowerHigh = gpuPowerHigh;
    }

    if (topProcessEnabled !== state.topProcessEnabled) {
      newLines.push(formatRelayDmesgLine(
        "info",
        "top process",
        topProcessEnabled ? "enable" : "disable",
        now
      ));
      state.topProcessEnabled = topProcessEnabled;
    }

    connectivityChecks
      .filter((check) => check.key !== "lan")
      .forEach((check) => {
        const node = connectivityNodeName(check);
        const wasReachable = state.nodeReachable[check.key];
        const isReachable = Boolean(check.reachable);
        const timeoutText = compactError(check.error || (isReachable ? "" : "timeout"));

        if (wasReachable === undefined) {
          state.nodeReachable[check.key] = isReachable;
          if (!isReachable) {
            newLines.push(formatRelayDmesgLine(
              "warn",
              "casper",
              `${node} timeout: ${timeoutText} target=${compactTarget(check.target)}`,
              now
            ));
          }
          return;
        }

        if (wasReachable !== isReachable) {
          if (!isReachable) {
            newLines.push(formatRelayDmesgLine(
              "warn",
              "casper",
              `${node} timeout: ${timeoutText} target=${compactTarget(check.target)}`,
              now
            ));
          }
          state.nodeReachable[check.key] = isReachable;
        }
      });

    const magiSnapshot = {
      melchior: magiVotes.find((vote) => vote.name.startsWith("MELCHIOR"))?.status ?? "idle",
      balthasar: magiVotes.find((vote) => vote.name.startsWith("BALTHASAR"))?.status ?? "idle",
      casper: magiVotes.find((vote) => vote.name.startsWith("CASPER"))?.status ?? "idle"
    };

    Object.entries(magiSnapshot).forEach(([node, status]) => {
      const previousStatus = state.magi[node];
      if (previousStatus !== status) {
        newLines.push(formatRelayDmesgLine(
          "warn",
          "magi",
          `${node} verdict changed ${formatMagiLogStatus(state.magi[node])} -> ${formatMagiLogStatus(status)}`,
          now
        ));
        state.magi[node] = status;
      }
    });

    if (newLines.length) {
      setRelayLogLines((current) => appendRelayLines(current, newLines, 50));
    }
  }, [
    snapshot.updatedAt,
    liveChannelCount,
    metrics.cpuTemp.value,
    metrics.gpuTemp.value,
    metrics.cpuPower.value,
    metrics.gpuPower.value,
    metrics.fps.value,
    metrics.frameTime.value,
    topProcessEnabled,
    connectivityChecks,
    magiVotes
  ]);

  useEffect(() => {
    const knownLines = [
      ...relayTypedLines,
      ...(relayTypingLine ? [relayTypingLine] : []),
      ...relayTypeQueue
    ];
    const common = commonPrefixLineCount(knownLines, relayLogLines);

    if (common !== knownLines.length) {
      setRelayTypedLines(relayLogLines);
      setRelayTypeQueue([]);
      setRelayTypingLine(null);
      setRelayTypingCharCount(0);
      return;
    }

    if (relayLogLines.length > knownLines.length) {
      const appended = relayLogLines.slice(knownLines.length);
      if (appended.length) {
        setRelayTypeQueue((queue) => [...queue, ...appended]);
      }
    }
  }, [relayLogLines, relayTypedLines, relayTypingLine, relayTypeQueue]);

  useEffect(() => {
    if (relayTypingLine || relayTypeQueue.length === 0) {
      return;
    }

    setRelayTypingLine(relayTypeQueue[0]);
    setRelayTypingCharCount(0);
    setRelayTypeQueue((queue) => queue.slice(1));
  }, [relayTypeQueue, relayTypingLine]);

  useEffect(() => {
    if (!relayTypingLine) {
      return;
    }

    if (relayTypingCharCount < getRelayVisibleLength(relayTypingLine)) {
      const timer = window.setTimeout(() => {
        setRelayTypingCharCount((count) => count + 1);
      }, RELAY_TYPE_SPEED_MS);
      return () => window.clearTimeout(timer);
    }

    const finishTimer = window.setTimeout(() => {
      setRelayTypedLines((current) => appendRelayLines(current, [relayTypingLine], 50));
      setRelayTypingLine(null);
      setRelayTypingCharCount(0);
    }, RELAY_LINE_DELAY_MS);

    return () => window.clearTimeout(finishTimer);
  }, [relayTypingLine, relayTypingCharCount]);

  return (
    <div
      className="sensor-stage transition-colors duration-500"
      style={{ backgroundColor: isWarning ? "#1A0000" : "#000000" }}
    >
      <div className="fixed-layout-stage">
        <div
          className="fixed-layout-canvas"
          style={{
            width: `${fixedLayoutWidth}px`,
            height: `${fixedLayoutHeight}px`,
            transform: `scale(${layoutScale})`
          }}
        >
      <header className={`w-full border-b-2 ${majorFrameBorder} bg-bg-base`}>
        <div className="px-4 py-3 flex flex-row items-center justify-between gap-3 warning-banner-flow">
          <div
            className="text-left shrink-0 px-3 py-2 border border-nerv-orange/25 cursor-pointer active:scale-[0.99] select-none"
            onClick={toggleFullscreen}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                toggleFullscreen();
              }
            }}
            title="Tap to toggle fullscreen"
          >
            <h1
              className="relative z-10 text-white text-4xl font-black uppercase leading-none"
              style={{ fontFamily: "var(--font-nerv-display)", letterSpacing: "-0.02em" }}
            >
              HOST-UI
            </h1>
            <p
              className="relative z-10 text-nerv-mid-gray text-xs uppercase tracking-[0.35em]"
              style={{ fontFamily: "var(--font-nerv-display)" }}
            >
              WINDOWS COMMAND CENTER
            </p>
          </div>

          <code
            className="text-xs font-mono bg-nerv-black/60 px-3 py-1.5 border whitespace-nowrap"
            style={{ color: "var(--color-sync-orange)", borderColor: "color-mix(in srgb, var(--color-sync-orange) 30%, transparent)" }}
          >
            SOURCE: {snapshot.sourceName || "OFFLINE"} / CHANNELS: {snapshot.sensorCount || sensors.length}
          </code>

          <div className="flex items-center gap-3 flex-wrap justify-end">
            <div className="bg-black/65 border border-nerv-orange/25 px-2 py-1.5 backdrop-blur-[1px]">
            <SegmentDisplay value={clockSeconds} format="H:MM:SS" color="orange" size="sm" />
            </div>
            <div
              className="border bg-black/65 px-3 py-1.5 text-xs font-bold uppercase tracking-[0.18em] backdrop-blur-[1px]"
              style={{
                borderColor: isWarning
                  ? "color-mix(in srgb, var(--color-sync-red) 55%, transparent)"
                  : "color-mix(in srgb, var(--color-sync-cyan) 55%, transparent)",
                color: isWarning ? "var(--color-sync-red)" : "var(--color-sync-cyan)",
                fontFamily: "var(--font-nerv-display)"
              }}
            >
              {isWarning ? "CHECK HOST" : "STABLE"}
            </div>
          </div>
        </div>
      </header>

      <div
        className={`flex flex-row items-center justify-between px-4 py-1.5 border-b ${sectionDivider} gap-2 ${
          isWarning ? "bg-nerv-red/10" : "bg-nerv-dark-gray"
        }`}
      >
        <div className="flex items-center gap-3">
          <div className={`w-2 h-2 ${isWarning ? "bg-nerv-red animate-pulse" : "bg-nerv-orange"}`} />
          <span
            className={`text-xs uppercase tracking-[0.2em] font-bold ${
              isWarning ? "text-nerv-red" : "text-nerv-orange"
            }`}
            style={{ fontFamily: "var(--font-nerv-display)" }}
          >
            {isWarning ? "SENSOR THRESHOLD WARNING" : "COMMAND GRID STABLE"}
          </span>
        </div>
        <span className="text-xs font-mono text-nerv-mid-gray">
          UPDATED {new Date(snapshot.updatedAt || Date.now()).toLocaleTimeString("zh-CN", { hour12: false })}
        </span>
      </div>

      <main className={`grid grid-cols-12 gap-0 border-b ${majorFrameBorder}`}>
        <div className={`col-span-3 border-r ${sectionDivider} p-3 flex flex-col gap-4`}>
          <div className="w-full space-y-4">
            <h3
              className="text-xs uppercase tracking-[0.2em] font-bold text-nerv-orange"
              style={{ fontFamily: "var(--font-nerv-display)" }}
            >
              SENSOR SYNCHRONIZATION
            </h3>

            {metricSpecs.map((spec, index) => (
              <div key={spec.key} className="space-y-1">
                <div className="flex items-center justify-between text-xs font-mono text-nerv-mid-gray">
                  <span>{spec.id}</span>
                  <span
                    className={`text-xs font-mono font-bold ${getSensorSyncColor(values[index]).text}`}
                    style={{ fontFamily: "var(--font-nerv-mono)" }}
                  >
                    {formatMetric(metrics[spec.key])}
                  </span>
                </div>
                <SensorSyncProgressBar value={values[index]} label={spec.name} blocks={15} />
              </div>
            ))}

            <Divider color="orange" variant="dashed" />

            <SystemPhaseStack rows={phaseRows} />
            <MusicDeploymentPanel sensors={sensors} />
          </div>
        </div>

        <div className={`col-span-6 border-r ${sectionDivider} flex flex-row`}>
          <div className="shrink-0 flex flex-col">
            <TraceWavePanel
              className={`border-b ${sectionDivider}`}
              title="CORE TEMP"
              samples={traceHistory.thermal}
              maxValue={100}
              unit="C"
              seriesA={{ label: "CPU", color: "var(--color-sync-orange)", value: metrics.cpuTemp.value }}
              seriesB={{ label: "GPU", color: "var(--color-sync-red)", value: metrics.gpuTemp.value }}
            />

            <TraceWavePanel
              className={`border-b ${sectionDivider}`}
              title="NETWORK"
              samples={traceHistory.network}
              maxValue={networkTraceMax}
              unit="KB/s"
              compactLegend
              seriesA={{ label: "UP", color: "var(--color-sync-orange)", value: metrics.networkUp.value }}
              seriesB={{ label: "DOWN", color: "var(--color-sync-red)", value: metrics.networkDown.value }}
            />

            <TraceWavePanel
              className={`border-t ${sectionDivider}`}
              title="FAN"
              samples={traceHistory.fans}
              maxValue={fanTraceMax}
              unit="RPM"
              series={[
                { key: "a", label: "GPU", color: "var(--color-sync-orange)", value: fanSensors[0]?.value, unit: "RPM" },
                { key: "b", label: "CPU", color: "var(--color-sync-red)", value: fanSensors[1]?.value, unit: "RPM" }
              ]}
            />

            <TraceWavePanel
              className={`border-t ${sectionDivider}`}
              title="SSD THERMAL"
              samples={traceHistory.ssd}
              maxValue={100}
              unit="C"
              seriesA={{ label: ssdLegendName(ssdSensors[0]?.name) || "SSD 1", color: "var(--color-sync-orange)", value: ssdSensors[0]?.value }}
              seriesB={{ label: ssdLegendName(ssdSensors[1]?.name) || "SSD 2", color: "var(--color-sync-red)", value: ssdSensors[1]?.value }}
            />

            <TraceWavePanel
              title="FPS"
              samples={traceHistory.frame}
              maxValue={frameTraceMax}
              unit="frame"
              clampSeriesB
              seriesA={{ label: "FPS", color: "var(--color-sync-orange)", value: metrics.fps.value, unit: "FPS" }}
              seriesB={{ label: "FRAME TIME", color: "var(--color-sync-red)", value: metrics.frameTime.value, unit: "ms" }}
            />

            <TraceWavePanel
              className={`border-t ${sectionDivider}`}
              title="MEMORY USAGE"
              samples={traceHistory.usage}
              maxValue={100}
              unit="%"
              seriesA={{ label: "MEM", color: "var(--color-sync-orange)", value: metrics.memory.value, unit: "%" }}
              seriesB={{ label: "VRAM", color: "var(--color-sync-red)", value: metrics.vramUsage.value, unit: "%" }}
            />
          </div>

          <LiveRelayCorePanel
            tick={clockSeconds}
            sectionDivider={sectionDivider}
            relayLogLines={relayDisplayLines}
            operationsLog={operationsLog}
            channelCount={liveChannelCount}
            magiVotes={magiVotes}
            topProcessEnabled={topProcessEnabled}
            topProcessPending={topProcessPending}
            toggleTopProcess={toggleTopProcess}
          />
        </div>

        <div className="col-span-3 p-3 flex flex-col gap-4">
          <h3
            className="text-xs uppercase tracking-[0.2em] font-bold text-nerv-orange"
            style={{ fontFamily: "var(--font-nerv-display)" }}
          >
            NODE STATUS
          </h3>

          <div className="grid grid-cols-1 items-start gap-2">
            <ConnectivityGauges checks={connectivityChecks} />
          </div>

          <div
            className="h-px w-full"
            style={{
              backgroundImage:
                "repeating-linear-gradient(90deg, var(--color-sync-orange), var(--color-sync-orange) 8px, transparent 8px, transparent 14px)"
            }}
          />

          <MagiDecisionBraid votes={magiVotes} tick={clockSeconds} connectivityChecks={connectivityChecks} compact />
        </div>
      </main>

        </div>
      </div>
    </div>
  );
}

function TraceWavePanel({ title, samples, maxValue, unit, series, seriesA, seriesB, compactLegend = false, clampSeriesB = false, className = "" }) {
  const chartSeries = series || [
    { ...seriesA, key: "a" },
    { ...seriesB, key: "b", clampToEdge: clampSeriesB }
  ];
  return (
    <div className={`${className} flex w-[300px] flex-col h-[150px]`}>
      <div className="flex items-center justify-between px-3 py-1 bg-nerv-dark-gray border-b border-nerv-mid-gray/30">
        <span
          className="text-xs uppercase tracking-[0.2em] font-bold"
          style={{ color: "var(--color-sync-blue-gray)", fontFamily: "var(--font-nerv-display)" }}
        >
          {title}
        </span>
        <div className="flex max-w-[58%] flex-wrap justify-end gap-x-2 gap-y-0.5 text-[10px] font-mono">
          {chartSeries.map((item) => (
            <span className="flex items-center gap-1" key={item.key}>
              <span className="w-3 h-0.5 inline-block" style={{ backgroundColor: item.color }} />
              <span style={{ color: item.color }}>{compactLegend ? compactLabel(item.label) : item.label}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="flex-1">
        <SymmetricTraceChart
          samples={samples}
          maxValue={maxValue}
          unit={unit}
          series={chartSeries}
        />
      </div>
    </div>
  );
}

function LiveRelayCorePanel({
  tick,
  sectionDivider,
  relayLogLines,
  operationsLog,
  channelCount,
  magiVotes,
  topProcessEnabled,
  topProcessPending,
  toggleTopProcess
}) {
  const signalLocked = (magiVotes || []).some((vote) => vote.status === "rejected");
  const signalVerdict = signalLocked ? "lock" : "tracked";
  const topProcessTheme = topProcessEnabled
    ? {
        panelColor: "var(--color-sync-orange)",
        panelBorderAlpha: "45%",
        headerBorderAlpha: "30%",
        metaAlpha: "70%",
        gridColor: "orange",
        gridStateClass: "is-on"
      }
    : {
        panelColor: "var(--color-sync-red)",
        panelBorderAlpha: "45%",
        headerBorderAlpha: "30%",
        metaAlpha: "70%",
        gridColor: "orange",
        gridStateClass: "is-off"
      };

  return (
    <div className={`flex flex-1 min-w-[18rem] border-l ${sectionDivider} bg-black/55`}>
      <div className="flex w-full flex-col">
        <div className={`border-b ${sectionDivider} px-3 py-2`}>
          <div className="text-[9px] uppercase tracking-[0.22em] text-nerv-white/40" style={{ fontFamily: "var(--font-nerv-mono)" }}>
            routing console
          </div>
          <div className="mt-1 text-[1.05rem] uppercase tracking-[0.1em] text-nerv-orange" style={{ fontFamily: "var(--font-nerv-display)" }}>
            Live relay core
          </div>
          <div className="mt-1 text-[10px] uppercase tracking-[0.14em] text-nerv-white/48" style={{ fontFamily: "var(--font-nerv-mono)" }}>
            video ingest / rail pressure / verdict traffic
          </div>
        </div>

        <div className={`grid grid-cols-[auto_1fr_auto] items-center gap-3 border-b ${sectionDivider} p-3`}>
          <SegmentDisplay value={channelCount} format="raw" digits={3} size="lg" color="orange" label="CHENNAI" />
          <div className="border border-nerv-white/10 px-3 py-2">
            <div className="text-[9px] uppercase tracking-[0.22em] text-nerv-white/38" style={{ fontFamily: "var(--font-nerv-mono)" }}>
              relay status
            </div>
            <div className="mt-2 text-[1.05rem] uppercase tracking-[0.12em]" style={{ color: "var(--color-sync-orange)", fontFamily: "var(--font-nerv-display)" }}>
              packet stabilizer engaged
            </div>
          </div>
          <div className="border border-nerv-red/22 bg-black/70 px-3 py-2 min-w-[12rem]">
            <div className="text-[9px] uppercase tracking-[0.2em] text-nerv-white/35" style={{ fontFamily: "var(--font-nerv-mono)" }}>
              signal verdict
            </div>
            <div
              className={`mt-2 text-[1.4rem] uppercase leading-none tracking-[0.08em] ${signalLocked ? "text-nerv-red" : "text-nerv-orange"}`}
              style={{ fontFamily: "var(--font-nerv-display)" }}
            >
              {signalVerdict}
            </div>
            <div className="mt-2 text-[9px] uppercase tracking-[0.16em] text-nerv-white/46" style={{ fontFamily: "var(--font-nerv-mono)" }}>
              lane // stamp readable in dedicated panel
            </div>
          </div>
        </div>

        <div className="p-3">
          <TerminalDisplay
            title="MAGI.LOG"
            lines={relayLogLines}
            color="orange"
            showLineNumbers
            prompt=">"
            renderLine={renderRelayLogTokenLine}
            maxHeight="320px"
            className="bg-black/80 relay-terminal-hide-scrollbar"
            onWheel={(event) => event.preventDefault()}
            onTouchMove={(event) => event.preventDefault()}
          />
        </div>
        <div className={`border-t ${sectionDivider} p-3`}>
          <div
            className="border bg-nerv-black"
            style={{ borderColor: `color-mix(in srgb, ${topProcessTheme.panelColor} ${topProcessTheme.panelBorderAlpha}, transparent)` }}
          >
            <div
              className="flex items-center justify-between gap-3 border-b bg-nerv-dark-gray px-3 py-1.5"
              style={{ borderColor: `color-mix(in srgb, ${topProcessTheme.panelColor} ${topProcessTheme.headerBorderAlpha}, transparent)` }}
            >
              <button
                type="button"
                onClick={toggleTopProcess}
                disabled={topProcessPending}
                className={`text-xs uppercase tracking-[0.2em] font-bold ${
                  topProcessPending ? "opacity-60 cursor-wait" : "cursor-pointer"
                }`}
                style={{ color: topProcessTheme.panelColor, fontFamily: "var(--font-nerv-display)" }}
              >
                {`TOP PROCESS ${topProcessEnabled ? "ON" : "OFF"}`}
              </button>
              <span
                className="text-[10px] font-mono"
                style={{ color: `color-mix(in srgb, ${topProcessTheme.panelColor} ${topProcessTheme.metaAlpha}, transparent)` }}
              >
                {operationsLog.length} ENTRIES
              </span>
            </div>
            <DataGrid
              columns={[
                { key: "time", header: "TIMESTAMP", width: "120px", sortable: true },
                { key: "operation", header: "OPERATION", sortable: true },
                { key: "priority", header: "PRIORITY", align: "center", sortable: true },
                { key: "operator", header: "SOURCE", align: "center" },
                { key: "status", header: "STATUS", align: "right" }
              ]}
              data={operationsLog}
              color={topProcessTheme.gridColor}
              showIndex
              pageSize={7}
              maxHeight="240px"
              className={`top-process-grid ${topProcessTheme.gridStateClass} border-0`}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function SymmetricTraceChart({ samples, maxValue, unit, series }) {
  const width = 300;
  const height = 100;
  const safeMax = Math.max(1, maxValue);
  const gridLines = useMemo(() => {
    const lines = [];
    const gridSpacing = 20;
    for (let x = 0; x <= width; x += gridSpacing) {
      lines.push({ x1: x, y1: 0, x2: x, y2: height });
    }
    for (let y = 0; y <= height; y += gridSpacing) {
      lines.push({ x1: 0, y1: y, x2: width, y2: y });
    }
    return lines;
  }, []);
  const pathsBySeries = series.map((item) => ({
    ...item,
    paths: positiveTracePaths(samples, item.key, safeMax, width, height, item.clampToEdge)
  }));

  return (
    <div className="bg-nerv-black border border-nerv-mid-gray flex h-full flex-col">
      <div className="flex-1 h-[100px]">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          height="100%"
          preserveAspectRatio="xMidYMid meet"
          className="block"
          shapeRendering="geometricPrecision"
        >
          {gridLines.map((line, index) => (
            <line
              key={index}
              x1={line.x1}
              y1={line.y1}
              x2={line.x2}
              y2={line.y2}
              stroke="var(--color-sync-cyan)"
              strokeWidth="0.3"
              opacity="0.8"
            />
          ))}
          <line x1="0" y1={height - 2} x2={width} y2={height - 2} stroke="var(--color-sync-cyan)" strokeWidth="0.6" opacity="1" />

          {pathsBySeries.map((item) => (
            <MirroredTracePaths paths={item.paths} color={item.color} key={item.key} />
          ))}

          <text x="4" y="12" fontSize="8" fill="color-mix(in srgb, var(--color-sync-cyan) 80%, transparent)" fontFamily="var(--font-nerv-mono)">
            +{formatAxisValue(safeMax, unit)}
          </text>
          <text x="4" y={height - 4} fontSize="8" fill="color-mix(in srgb, var(--color-sync-cyan) 80%, transparent)" fontFamily="var(--font-nerv-mono)">
            0.0
          </text>
        </svg>
      </div>
      <div className="flex items-center justify-between border-t border-nerv-mid-gray bg-nerv-dark-gray px-3 py-0.5 text-[12px] font-bold font-mono text-nerv-mid-gray">
        {series.map((item) => (
          <span key={item.key} style={{ color: item.color }}>
            {compactLabel(item.label)}: {formatValue(item.value, item.unit || unit)}
          </span>
        ))}
      </div>
    </div>
  );
}

function MirroredTracePaths({ paths, color }) {
  return paths.map((path, index) => (
    <g key={`${color}-${index}`}>
      <path
        d={path}
        fill="none"
        stroke={color}
        strokeWidth="1.2"
        opacity="0.18"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={path}
        fill="none"
        stroke={color}
        strokeWidth="0.8"
        opacity="1"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </g>
  ));
}

function ConnectivityGauges({ checks }) {
  const baseRows = checks.length ? checks : fallbackConnectivityChecks();
  const preferredOrder = {
    lan: 0,
    bilibili: 1,
    google: 2
  };
  const rows = [...baseRows].sort((a, b) => {
    const aRank = preferredOrder[a.key] ?? 100;
    const bRank = preferredOrder[b.key] ?? 100;
    if (aRank !== bRank) {
      return aRank - bRank;
    }
    return 0;
  });
  const ordinalNames = ["FIRST.C", "SECOND.C", "THIRD.C", "FOURTH.C", "FIFTH.C", "SIXTH.C"];
  const channelProfiles = [
    {
      designation: "FIRST.C",
      name: "CHANNEL-01",
      plug: "TEST PLUG 00",
      unit: "MONITOR 00",
      accent: "#00F6FF",
      border: "rgba(0, 246, 255, 0.34)",
      tint: "linear-gradient(180deg, rgba(12, 74, 184, 0.32), rgba(4, 8, 24, 0.18) 38%, rgba(0, 0, 0, 0.82))"
    },
    {
      designation: "THIRD.C",
      name: "CHANNEL-02",
      plug: "TEST PLUG 01",
      unit: "MONITOR 01",
      accent: "#7B8DFF",
      border: "rgba(123, 141, 255, 0.34)",
      tint: "linear-gradient(180deg, rgba(28, 20, 108, 0.3), rgba(4, 8, 24, 0.14) 40%, rgba(0, 0, 0, 0.82))"
    },
    {
      designation: "SECOND.C",
      name: "CHANNEL-03",
      plug: "TEST PLUG 02",
      unit: "MONITOR 02",
      accent: "#FF5B43",
      border: "rgba(255, 91, 67, 0.34)",
      tint: "linear-gradient(180deg, rgba(112, 26, 44, 0.28), rgba(12, 8, 18, 0.14) 40%, rgba(0, 0, 0, 0.84))"
    }
  ];

  return (
    <div className="grid grid-cols-2 gap-2">
      {rows.map((check, index) => {
        const profile = channelProfiles[index % channelProfiles.length];
        const plugLabel = `TEST PLUG ${String(index).padStart(2, "0")}`;
        const monitorUnit = `MONITOR ${String(index).padStart(2, "0")}`;
        const nodeName = connectivityNodeName(check);
        const rawLatency = Number.isFinite(check.latencyMs) ? Math.max(0, check.latencyMs) : null;
        const clampedLatency = Math.max(0, Math.min(500, rawLatency ?? 500));
        const percentValue = Math.round((clampedLatency / 500) * 100);
        const isElevated = !check.reachable || (rawLatency ?? 500) >= 300;
        const barColor = !check.reachable || !Number.isFinite(rawLatency)
          ? "var(--color-sync-red)"
          : rawLatency < 50
            ? "var(--color-sync-blue-gray)"
            : rawLatency <= 100
              ? "var(--color-sync-cyan)"
              : rawLatency <= 300
                ? "var(--color-sync-orange)"
                : "var(--color-sync-red)";
        const checkText = check.reachable ? "CHECK O.K." : "CHECK ALT";
        const statusText = Number.isFinite(rawLatency)
          ? `PING ${Math.round(rawLatency)}MS`
          : "PING N/A";

        return (
          <div
            className="relative min-h-[8.8rem] overflow-hidden border bg-black"
            key={check.key}
            title={check.error || check.target}
            style={{
              borderColor: profile.border,
              boxShadow: `inset 0 0 0 1px ${profile.border}, 0 0 28px ${profile.border.replace("0.34", "0.18")}`
            }}
          >
            <video
              autoPlay
              loop
              muted
              playsInline
              className="absolute inset-0 h-full w-full object-cover opacity-55"
              src={surveillanceVideoSrc}
              style={{ objectPosition: "center center", filter: "contrast(1.08) saturate(0.78) brightness(0.5)" }}
              onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                if (Number.isFinite(video.duration) && video.duration > 0) {
                  // Desynchronize feeds by seeking to different random points and rates.
                  const randomOffset = (Math.random() * 0.85 + (index % 6) * 0.03) % 1;
                  video.currentTime = video.duration * randomOffset;
                }
                video.playbackRate = 0.92 + Math.random() * 0.2;
              }}
            />
            <div className="absolute inset-0" style={{ background: profile.tint }} />
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_18%,rgba(255,255,255,0.14),transparent_42%),linear-gradient(180deg,transparent,rgba(0,0,0,0.34)_48%,rgba(0,0,0,0.82))]" />
            <div className="absolute inset-y-0 left-[50%] w-px -translate-x-1/2 bg-white/12" />

            <div className="absolute left-2 right-2 top-2 flex items-start justify-between gap-2">
              <div>
                <div
                  className="text-[0.78rem] uppercase tracking-[0.12em]"
                  style={{ fontFamily: "var(--font-nerv-display)", color: profile.accent }}
                >
                  {ordinalNames[index] || `NODE-${index + 1}`}
                </div>
                <div
                  className="mt-0.5 text-[1.05rem] uppercase leading-none tracking-[0.08em]"
                  style={{ fontFamily: "var(--font-nerv-display)", color: "var(--color-sync-blue-gray)" }}
                >
                  {nodeName}
                </div>
              </div>
              <div
                className="border px-2 py-1 text-right text-[9px] uppercase tracking-[0.16em]"
                style={{
                  fontFamily: "var(--font-nerv-mono)",
                  color: isElevated ? "#FF9900" : profile.accent,
                  borderColor: isElevated ? "rgba(255,153,0,0.5)" : profile.border,
                  backgroundColor: "rgba(0,0,0,0.58)"
                }}
              >
                <div>FEED {isElevated ? "VECTORED" : "HELD"}</div>
                <div className="mt-1 opacity-70">{statusText}</div>
              </div>
            </div>

            <div className="absolute bottom-2 left-2 right-2 grid grid-cols-[minmax(0,1fr)_auto] gap-2">
              <div className="grid gap-2">
                <div
                  className="flex items-center justify-between border px-2 py-1 text-[10px] uppercase tracking-[0.15em]"
                  style={{
                    fontFamily: "var(--font-nerv-mono)",
                    color: "#FF7AB9",
                    borderColor: "rgba(255, 122, 185, 0.35)",
                    backgroundColor: "rgba(16, 0, 18, 0.6)"
                  }}
                >
                  <span>{plugLabel}</span>
                  <span>{compactNodeName(nodeName)}</span>
                </div>
                <div
                  className="h-3 overflow-hidden border"
                  style={{
                    borderColor: profile.border,
                    backgroundColor: "rgba(0,0,0,0.72)"
                  }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${percentValue}%`,
                      backgroundColor: barColor,
                      boxShadow: `0 0 12px ${barColor}33`,
                      backgroundImage:
                        "repeating-linear-gradient(90deg, transparent, transparent 8px, rgba(0,0,0,0.38) 8px, rgba(0,0,0,0.38) 10px)"
                    }}
                  />
                </div>
              </div>
              <div
                className="flex min-w-[4.7rem] items-center justify-center border px-1.5 py-1 text-center text-[0.78rem] uppercase tracking-[0.06em]"
                style={{
                  fontFamily: "var(--font-nerv-display)",
                  color: isElevated ? "#FF2B1D" : "#FF7AB9",
                  borderColor: isElevated ? "rgba(255,43,29,0.5)" : "rgba(255, 122, 185, 0.35)",
                  backgroundColor: "rgba(0,0,0,0.68)",
                  lineHeight: "1.05"
                }}
              >
                  <span>
                    {checkText}
                    <br />
                  {monitorUnit}
                  </span>
                </div>
            </div>
            <div
              className="absolute left-2 top-[4.5rem] text-[8px] uppercase tracking-[0.14em] text-nerv-white/72"
              style={{ fontFamily: "var(--font-nerv-mono)" }}
            >
              TGT: {compactTarget(check.target)}
            </div>
            {!check.reachable && (
              <div
                className="absolute right-2 top-[4.5rem] text-[8px] uppercase tracking-[0.12em] text-nerv-red"
                style={{ fontFamily: "var(--font-nerv-mono)" }}
              >
                ERR: {compactError(check.error)}
              </div>
            )}
            <div className="absolute inset-0 pointer-events-none">
              <div
                className="absolute inset-y-0 left-0 w-px opacity-25"
                style={{
                  background:
                    "repeating-linear-gradient(180deg, transparent, transparent 6px, rgba(255,255,255,0.28) 6px, rgba(255,255,255,0.28) 7px)"
                }}
              />
              <div
                className="absolute inset-y-0 right-0 w-px opacity-25"
                style={{
                  background:
                    "repeating-linear-gradient(180deg, transparent, transparent 6px, rgba(255,255,255,0.28) 6px, rgba(255,255,255,0.28) 7px)"
                }}
              />
              <div
                className="absolute inset-x-0 top-0 h-px opacity-35"
                style={{
                  background:
                    "repeating-linear-gradient(90deg, transparent, transparent 8px, rgba(255,255,255,0.32) 8px, rgba(255,255,255,0.32) 9px)"
                }}
              />
              <div
                className="absolute inset-x-0 bottom-0 h-px opacity-35"
                style={{
                  background:
                    "repeating-linear-gradient(90deg, transparent, transparent 8px, rgba(255,255,255,0.32) 8px, rgba(255,255,255,0.32) 9px)"
                }}
              />
            </div>
            <div className="absolute inset-0 pointer-events-none opacity-30">
              <div
                className="h-full w-full"
                style={{
                  background:
                    "repeating-linear-gradient(180deg, transparent, transparent 3px, rgba(255,255,255,0.04) 3px, rgba(255,255,255,0.04) 6px)"
                }}
              />
            </div>
            <div className="absolute inset-0 pointer-events-none">
              <div
                className="absolute inset-0"
                style={{
                    backgroundImage:
                      "linear-gradient(180deg, transparent, transparent 58%, rgba(0,0,0,0.42) 72%, rgba(0,0,0,0.72))"
                  }}
                />
              </div>
          </div>
        );
      })}
    </div>
  );
}

function MagiDecisionBraid({ votes, tick, connectivityChecks = [], compact = false }) {
  const melchior = votes.find((vote) => vote.name.startsWith("MELCHIOR")) ?? votes[0];
  const balthasar = votes.find((vote) => vote.name.startsWith("BALTHASAR")) ?? votes[1] ?? votes[0];
  const casper = votes.find((vote) => vote.name.startsWith("CASPER")) ?? votes[2] ?? votes[0];
  const decisionStatus = resolveMagiDecisionStatus(votes);

  return (
    <div
      className={`relative flex-1 overflow-hidden border bg-black ${compact ? "px-2 py-2" : "px-5 py-5"}`}
      style={{ borderColor: "color-mix(in srgb, var(--color-sync-orange) 28%, transparent)" }}
    >
      <MagiDecisionRails compact={compact} />
      <MagiDecisionCornerLabel side="left" label="提訴" compact={compact} />
      <MagiDecisionCornerLabel side="right" label="決議" compact={compact} />
      <MagiDecisionCodeLabel checks={connectivityChecks} compact={compact} />
      <MagiDecisionStatusLabel status={decisionStatus} compact={compact} />
      <div
        className={`${compact ? "mb-2 pb-2" : "mb-3 pb-3"} flex items-center justify-between gap-3 border-b`}
        style={{ borderColor: "color-mix(in srgb, var(--color-sync-orange) 18%, transparent)" }}
      >
        <div>
          <div
            className={`${compact ? "text-[8px] tracking-[0.18em]" : "text-[10px] tracking-[0.24em]"} uppercase text-nerv-white/34`}
            style={{ fontFamily: "var(--font-nerv-mono)" }}
          >
            magi / host consensus
          </div>
          <div
            className={`${compact ? "mt-0.5 text-[0.86rem]" : "mt-1 text-[1.1rem]"} uppercase tracking-[0.12em]`}
            style={{ color: "var(--color-sync-orange)", fontFamily: "var(--font-nerv-display)" }}
          >
            Decision braid
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1">
          {votes.map((vote) => {
            const meta = getMagiStatusMeta(vote.status);
            return (
              <div
                className={compact ? "h-2 w-2" : "h-2.5 w-2.5"}
                key={vote.name}
                style={{
                  backgroundColor: meta.accent
                }}
              />
            );
          })}
        </div>
      </div>

      <div className={`relative mx-auto w-fit ${compact ? "pt-3" : "pt-4"}`}>
        <div
          className="relative z-0 flex flex-col items-center"
          style={{ transform: "translateY(-4.32rem) scale(1.2)", transformOrigin: "center top" }}
        >
          <MagiBraidConnectors compact={compact} />
          <div
            className="relative z-10 w-[11.52rem]"
            style={{ transform: "translateY(38%)" }}
          >
            <MagiNode vote={balthasar} slot="top" compact={compact} />
          </div>
          <div className={`relative z-10 flex ${compact ? "gap-3" : "gap-4"}`}>
            <div className={`w-[11.52rem] ${compact ? "-translate-x-[2.125rem]" : "-translate-x-[2.1875rem]"}`}>
              <MagiNode vote={casper} slot="left" compact={compact} />
            </div>
            <div className={`w-[11.52rem] ${compact ? "translate-x-[2.125rem]" : "translate-x-[2.1875rem]"}`}>
              <MagiNode vote={melchior} slot="right" compact={compact} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function resolveMagiDecisionStatus(votes) {
  const statuses = votes.map((vote) => vote.status);
  if (statuses.some((status) => status === "computing")) return "computing";
  if (statuses.some((status) => status === "rejected")) return "rejected";
  if (statuses.length > 0 && statuses.every((status) => status === "accepted")) return "accepted";
  return "idle";
}

function MagiDecisionRails({ compact = false }) {
  return (
    <div
      className={`pointer-events-none absolute left-0 right-0 z-0 ${compact ? "top-[calc(3.7rem+7px)]" : "top-[calc(5rem+7px)]"}`}
      aria-hidden="true"
    >
      <div className="h-[9px] bg-[#0b5f3a]" />
      <div className={`${compact ? "mt-[calc(3.85rem-5px)]" : "mt-[calc(4.2rem-5px)]"} h-[9px] bg-[#0b5f3a]`} />
    </div>
  );
}

function MagiDecisionCornerLabel({ side, label, compact = false }) {
  return (
    <div
      className={`pointer-events-none absolute z-20 ${compact ? "top-[calc(3.7rem+7px)] w-[7rem]" : "top-[calc(5rem+7px)] w-[8.5rem]"} ${
        side === "left" ? (compact ? "left-[calc(0.75rem+25px)]" : "left-[calc(1.25rem+25px)]") : (compact ? "right-[calc(0.75rem+10px)]" : "right-[calc(1.25rem+10px)]")
      }`}
      aria-hidden="true"
    >
      <div
        className="relative whitespace-nowrap py-4 text-center text-[35px] leading-none"
        style={{
          color: "var(--color-sync-orange)",
          fontFamily: "var(--font-magi-status)",
          fontWeight: 700,
          letterSpacing: "0.5em",
          textShadow: "1px 0 #000, -1px 0 #000, 0 1px #000, 0 -1px #000"
        }}
      >
        {label}
      </div>
    </div>
  );
}

function MagiDecisionCodeLabel({ checks = [], compact = false }) {
  const httpStatusCode = resolveConnectivityHttpStatusCode(checks);

  return (
    <div
      className={`pointer-events-none absolute z-20 ${compact ? "left-[calc(0.75rem+25px)] top-[calc(3.7rem+7px+4.15rem+8px)]" : "left-[calc(1.25rem+25px)] top-[calc(5rem+7px+4.5rem+8px)]"}`}
      style={{
        color: "var(--color-sync-orange)",
        fontFamily: "var(--font-nerv-mono)",
        fontSize: compact ? "10px" : "12px",
        letterSpacing: "0.05em"
      }}
      aria-hidden="true"
    >
      <div className="font-black">CODE:{httpStatusCode ?? "---"}</div>
      <div className="pl-4 font-semibold">FILE:MAGI.OS</div>
      <div className="pl-4 font-semibold">PRIORITY:AAA</div>
      <div className="pl-4 font-semibold">EXTENTION:2004</div>
      <div className="pl-4 font-semibold">EX_MODE:OFF</div>
    </div>
  );
}

function resolveConnectivityHttpStatusCode(checks) {
  const httpChecks = (checks || []).filter((check) => check.key !== "lan");
  const google = httpChecks.find((check) => check.key === "google" && Number.isFinite(check.statusCode));
  if (google) {
    return google.statusCode;
  }

  const latest = httpChecks
    .filter((check) => Number.isFinite(check.statusCode))
    .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime())[0];

  return latest?.statusCode ?? null;
}

function MagiDecisionStatusLabel({ status, compact = false }) {
  const meta = getMagiStatusMeta(status);

  return (
    <div
      className={`pointer-events-none absolute z-20 flex justify-center ${compact ? "right-[calc(0.75rem-2px)] top-[calc(3.7rem+7px+4.15rem+18px)] w-[9rem]" : "right-[calc(1.25rem-2px)] top-[calc(5rem+7px+4.5rem+18px)] w-[10.5rem]"}`}
      aria-hidden="true"
    >
      <div
        className="inline-block whitespace-nowrap border-[4px] border-double px-0.5 py-0.5 text-center text-[40px] uppercase leading-none tracking-[0.08em]"
        style={{
          backgroundColor: "#000000",
          borderColor: meta.accent,
          color: meta.accent,
          fontFamily: "var(--font-magi-status)",
          fontWeight: 700,
          letterSpacing: "0.05em"
        }}
      >
        {meta.label}
      </div>
    </div>
  );
}

function MagiBraidConnectors({ compact = false }) {
  const blockWidth = 120;
  const blockHeight = 100;
  const blockWidthRem = 11.52;
  const gapRem = compact ? 0.75 : 1;
  const lowerShiftRem = compact ? 2.125 : 2.1875;
  const gap = gapRem / blockWidthRem * blockWidth;
  const lowerShift = lowerShiftRem / blockWidthRem * blockWidth;
  const viewWidth = blockWidth * 2 + gap + lowerShift * 2;
  const viewHeight = blockHeight * 2;
  const topX = (viewWidth - blockWidth) / 2;
  const topY = 35;
  const lowerY = blockHeight;
  const rightX = blockWidth + gap + lowerShift * 2;
  const topCutValue = compact ? 34 : 32;
  const lowerCutValue = compact ? 50 : 48;
  const lowerTopInset = compact ? 27 : 26;
  const lowerLift = 20;
  const lowerEdgeShift = 10;
  const lowerTopY = lowerTopInset - lowerLift + lowerEdgeShift;
  const lowerBottomY = blockHeight;
  const lowerDiagonalY = lowerTopInset - lowerLift + lowerCutValue;
  const lowerDiagonalOffset = lowerDiagonalY - lowerTopY;
  const topLeftMid = {
    x: topX + topCutValue / 2,
    y: topY + blockHeight - topCutValue / 2
  };
  const lowerLeftLineOffset = lowerY + lowerTopY - (blockWidth - lowerDiagonalOffset);
  const leftConnectorEnd = {
    x: (topLeftMid.x + topLeftMid.y - lowerLeftLineOffset) / 2,
    y: (topLeftMid.x + topLeftMid.y + lowerLeftLineOffset) / 2
  };
  const topRightMid = {
    x: topX + blockWidth - topCutValue / 2,
    y: topY + blockHeight - topCutValue / 2
  };
  const lowerRightLineOffset = rightX + lowerDiagonalOffset + lowerY + lowerTopY;
  const rightConnectorEnd = {
    x: (lowerRightLineOffset - (topRightMid.y - topRightMid.x)) / 2,
    y: (lowerRightLineOffset + (topRightMid.y - topRightMid.x)) / 2
  };
  const lowerBridgeY = lowerY + (lowerDiagonalY + lowerBottomY) / 2;
  const diagonalConnectorSlide = 8;
  const bridgeConnectorYOffset = -9;
  const leftInnerX = blockWidth;
  const rightInnerX = rightX;

  return (
    <svg
      className="pointer-events-none absolute left-1/2 top-0 z-0 h-[19.2rem] w-[28.05rem] -translate-x-1/2"
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      aria-hidden="true"
    >
      <g
        fill="none"
        stroke="var(--color-nerv-orange)"
        strokeLinecap="square"
        strokeLinejoin="miter"
        strokeWidth="4"
      >
        <line
          x1={topLeftMid.x + diagonalConnectorSlide}
          y1={topLeftMid.y + diagonalConnectorSlide}
          x2={leftConnectorEnd.x + diagonalConnectorSlide}
          y2={leftConnectorEnd.y + diagonalConnectorSlide}
        />
        <line
          x1={topRightMid.x - diagonalConnectorSlide}
          y1={topRightMid.y + diagonalConnectorSlide}
          x2={rightConnectorEnd.x - diagonalConnectorSlide}
          y2={rightConnectorEnd.y + diagonalConnectorSlide}
        />
        <line
          x1={leftInnerX}
          y1={lowerBridgeY + bridgeConnectorYOffset}
          x2={rightInnerX}
          y2={lowerBridgeY + bridgeConnectorYOffset}
        />
      </g>
    </svg>
  );
}

function MagiNode({ vote, slot, compact = false }) {
  const meta = getMagiStatusMeta(vote.status);
  const geometry = getMagiNodeGeometry(slot, compact);
  const statusTextOffsetX = vote.name.startsWith("CASPER")
    ? "-10px"
    : vote.name.startsWith("MELCHIOR")
      ? "10px"
      : "0px";
  const statusTextOffsetY = vote.name.startsWith("BALTHASAR") ? "-10px" : "0px";
  const statusFrameOffsetY = slot === "left" || slot === "right" ? "5px" : "0px";

  return (
    <div
      className={`relative aspect-[1.2/1] ${compact ? "px-3 py-2.5" : "px-4 py-3"}`}
    >
      <svg
        className="absolute inset-0 h-full w-full overflow-visible"
        viewBox="0 0 120 100"
        aria-hidden="true"
      >
        <polygon
          points={geometry.points}
          fill="#FF0000"
        />
        <polygon
          points={geometry.innerPoints}
          fill={meta.accent}
        />
      </svg>
      <div
        className="absolute inset-0 z-10"
        style={{ color: "#000000" }}
      >
        <div
          className={`absolute left-1/2 w-[calc(100%-1.25rem)] -translate-x-1/2 whitespace-nowrap text-center text-[20px] uppercase leading-none tracking-[0.03em] ${slot === "top" ? (compact ? "top-[calc(1.575rem-20px)]" : "top-[calc(1.85rem-20px)]") : (compact ? "bottom-[calc(1.325rem-10px)]" : "bottom-[calc(1.6rem-10px)]")}`}
          style={{ fontFamily: "var(--font-magi-status)", fontWeight: 700 }}
        >
          {vote.name}
        </div>
        <div
          className="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-[40px] uppercase leading-none tracking-[0.08em]"
          style={{
            fontFamily: "var(--font-magi-status)",
            fontWeight: 700,
            letterSpacing: "0.05em"
          }}
        >
          <span
            className="inline-block border-[2.5px] border-black px-0.5 py-0.5"
            style={{ transform: `translate(${statusTextOffsetX}, calc(${statusTextOffsetY} + ${statusFrameOffsetY}))` }}
          >
            {meta.label}
          </span>
        </div>
      </div>
    </div>
  );
}

function getMagiNodeGeometry(slot, compact) {
  const topCutValue = compact ? 34 : 32;
  const lowerCutValue = compact ? 50 : 48;
  const width = 120;
  const height = 100;
  const borderInset = 1.2;
  const lowerTopInset = compact ? 27 : 26;
  const lowerLift = 20;
  const lowerBottomExtension = 10;
  const lowerEdgeShift = 10;
  const lowerTopY = lowerTopInset - lowerLift + lowerEdgeShift;
  const lowerBottomY = height - lowerLift + lowerBottomExtension + lowerEdgeShift;
  const lowerDiagonalY = lowerTopInset - lowerLift + lowerCutValue;
  const lowerDiagonalOffset = lowerDiagonalY - lowerTopY;
  if (slot === "top") {
    const cutValue = topCutValue;
    const topEdgeY = -3;
    return {
      points: `0,${topEdgeY} ${width},${topEdgeY} ${width},${height - cutValue} ${width - cutValue},${height} ${cutValue},${height} 0,${height - cutValue}`,
      innerPoints: `${borderInset},${topEdgeY + borderInset} ${width - borderInset},${topEdgeY + borderInset} ${width - borderInset},${height - cutValue - borderInset} ${width - cutValue - borderInset},${height - borderInset} ${cutValue + borderInset},${height - borderInset} ${borderInset},${height - cutValue - borderInset}`,
      contentJustify: "justify-center gap-1.5",
      bodyClass: compact ? "px-4 py-1.5" : "px-5 py-2"
    };
  }

  if (slot === "left") {
    return {
      points: `0,${lowerTopY} ${width - lowerDiagonalOffset},${lowerTopY} ${width},${lowerDiagonalY} ${width},${lowerBottomY} 0,${lowerBottomY}`,
      innerPoints: `${borderInset},${lowerTopY + borderInset} ${width - lowerDiagonalOffset - borderInset},${lowerTopY + borderInset} ${width - borderInset},${lowerDiagonalY + borderInset} ${width - borderInset},${lowerBottomY - borderInset} ${borderInset},${lowerBottomY - borderInset}`,
      contentJustify: "justify-center gap-1.5",
      bodyClass: compact ? "px-4 py-1.25" : "px-5 py-1.5"
    };
  }

  return {
    points: `${lowerDiagonalOffset},${lowerTopY} ${width},${lowerTopY} ${width},${lowerBottomY} 0,${lowerBottomY} 0,${lowerDiagonalY}`,
    innerPoints: `${lowerDiagonalOffset + borderInset},${lowerTopY + borderInset} ${width - borderInset},${lowerTopY + borderInset} ${width - borderInset},${lowerBottomY - borderInset} ${borderInset},${lowerBottomY - borderInset} ${borderInset},${lowerDiagonalY + borderInset}`,
    contentJustify: "justify-center gap-1.5",
    bodyClass: compact ? "px-4 py-1.25" : "px-5 py-1.5"
  };
}

function SystemPhaseStack({ rows }) {
  return (
    <div className="flex flex-col">
      <div
        className="mb-1.5 border-b border-current/25 pb-1.5 text-[12.5px] uppercase tracking-[0.22em] font-bold text-nerv-orange"
        style={{ fontFamily: "var(--font-nerv-display)" }}
      >
        SYSTEM PHASES
      </div>
      <div className="flex flex-col gap-1">
        {rows.map((row) => (
          <div
            className="grid grid-cols-[84px_minmax(0,1fr)_70px] items-center gap-2 border border-white/10 bg-black/70 px-2 py-[0.3125rem]"
            key={row.label}
          >
            <span
              className="truncate text-[11.25px] uppercase tracking-[0.14em] text-nerv-white/62"
              style={{ fontFamily: "var(--font-nerv-mono)" }}
              title={row.label}
            >
              {row.label}
            </span>
            <div className="relative h-[15px] overflow-hidden border border-white/10 bg-black/60">
              <div className="absolute left-1/2 top-0 bottom-0 w-px -translate-x-1/2 bg-nerv-orange/60" />
              <div
                className={`absolute left-0 top-0 bottom-0 ${row.colorClass}`}
                style={{
                  width: `${row.percent}%`,
                  backgroundImage:
                    "repeating-linear-gradient(90deg, transparent, transparent 6px, rgba(0,0,0,0.38) 6px, rgba(0,0,0,0.38) 7px)"
                }}
              />
            </div>
            <span
              className={`truncate text-right text-[11.25px] font-bold uppercase ${row.textClass}`}
              style={{ fontFamily: "var(--font-nerv-mono)" }}
              title={row.value}
            >
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function MusicDeploymentPanel({ sensors }) {
  const music = readMusicInfo(sensors);
  const nameText = music.track === "--" ? "--" : music.track;
  const singersText = music.artist === "--" ? "--" : music.artist;

  return (
    <div className="mt-2">
      <div
        className="border bg-black p-3"
        style={{ borderColor: "color-mix(in srgb, var(--color-nerv-red) 45%, transparent)" }}
      >
        <div
          className="mb-2 border-b pb-2 text-xs font-bold uppercase tracking-[0.2em]"
          style={{
            borderColor: "color-mix(in srgb, var(--color-nerv-red) 30%, transparent)",
            color: "var(--color-nerv-red)",
            fontFamily: "var(--font-nerv-display)",
            fontWeight: 900
          }}
        >
          MUSIC
        </div>
        <div className="space-y-2 font-mono text-sm text-nerv-white/70">
          <div
            className="flex items-center justify-between gap-2 border-b pb-2"
            style={{ borderColor: "color-mix(in srgb, var(--color-nerv-red) 18%, transparent)" }}
          >
            <span className="shrink-0 font-semibold" style={{ color: "var(--color-nerv-red)" }}>NAME</span>
            <span className="truncate text-right font-semibold" style={{ color: "var(--color-nerv-red)" }} title={nameText}>{nameText}</span>
          </div>
          <div
            className="flex items-center justify-between gap-2 border-b pb-2"
            style={{ borderColor: "color-mix(in srgb, var(--color-nerv-red) 18%, transparent)" }}
          >
            <span className="shrink-0 font-semibold" style={{ color: "var(--color-nerv-red)" }}>SINGERS</span>
            <span className="truncate text-right font-semibold" style={{ color: "var(--color-nerv-red)" }} title={singersText}>{singersText}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function buildMetrics(sensors) {
  return {
    cpuTemp: metric(pick(sensors, "cpu", "Temperature"), "C"),
    gpuTemp: metric(pick(sensors, "gpu", "Temperature"), "C"),
    cpuLoad: metric(pick(sensors, "cpu", "Load"), "%"),
    gpuLoad: metric(pickPreferred(sensors, "gpu", "Load", ["GPU Utilization", "GPU usage", "GPU Core", "Core"]), "%"),
    memory: metric(pick(sensors, "memory", "Load"), "%"),
    vramUsage: metric(pickVideoMemoryUsage(sensors), "%"),
    memoryClock: metric(pick(sensors, "memory", "Clock"), "MHz"),
    cpuClock: metric(pick(sensors, "cpu", "Clock"), "MHz"),
    gpuClock: metric(pickPreferred(sensors, "gpu", "Clock", ["GPU Clock", "GPU Core", "Core clock", "Core"]), "MHz"),
    cpuPower: metric(pickPreferred(sensors, "cpu", "Power", ["CPU Package", "Package"]), "W"),
    gpuPower: metric(pickPreferred(sensors, "gpu", "Power", ["GPU"]), "W"),
    freeMemory: metric(pickMemoryData(sensors, ["free memory"]), "MB"),
    freeCDrive: metric(pickStorageData(sensors, ["drive c: free space"]), "GB"),
    freeVideoMemory: metric(pickVideoMemoryData(sensors), "MB"),
    volume: metric(pickVolumeData(sensors), "%"),
    fan: metric(pick(sensors, "system", "Fan") || pickByType(sensors, "Fan"), "RPM"),
    networkUp: metric(pickNetworkRate(sensors, "up"), "KB/s"),
    networkDown: metric(pickNetworkRate(sensors, "down"), "KB/s"),
    fps: metric(pickFrameMetric(sensors, "fps"), "FPS"),
    frameTime: metric(pickFrameMetric(sensors, "time"), "ms")
  };
}

function buildPhaseRows(metrics, snapshot) {
  return [
    metricPhase("CPU LOAD", metrics.cpuLoad, 100),
    metricPhase("GPU LOAD", metrics.gpuLoad, 100),
    metricPhase("CPU PWR", metrics.cpuPower, CPU_POWER_MAX),
    metricPhase("GPU PWR", metrics.gpuPower, GPU_POWER_MAX),
    metricPhase("FREE MEM", metrics.freeMemory, FREE_MEMORY_MAX_MB, { invert: true }),
    metricPhase("C:\\ FREE", metrics.freeCDrive, FREE_C_DRIVE_MAX_GB, { invert: true }),
    metricPhase("FREE VRAM", metrics.freeVideoMemory, FREE_VRAM_MAX_MB, { invert: true }),
    metricPhase("VOLUME", metrics.volume, 100, { offLabel: "OFF" })
  ];
}

function getSensorSyncColor(value) {
  if (value >= 75) {
    return {
      filled: "bg-[var(--color-sync-critical)]",
      glow: "shadow-[0_0_6px_color-mix(in_srgb,var(--color-sync-critical)_50%,transparent)]",
      text: "text-[var(--color-sync-critical)]",
      blink: true
    };
  }
  if (value >= 50) {
    return {
      filled: "bg-[var(--color-sync-high)]",
      glow: "shadow-[0_0_6px_color-mix(in_srgb,var(--color-sync-high)_30%,transparent)]",
      text: "text-[var(--color-sync-high)]",
      blink: false
    };
  }
  if (value >= 25) {
    return {
      filled: "bg-[var(--color-sync-mid)]",
      glow: "shadow-[0_0_6px_color-mix(in_srgb,var(--color-sync-mid)_30%,transparent)]",
      text: "text-[var(--color-sync-mid)]",
      blink: false
    };
  }
  return {
    filled: "bg-[var(--color-sync-low)]",
    glow: "shadow-[0_0_6px_color-mix(in_srgb,var(--color-sync-low)_30%,transparent)]",
    text: "text-[var(--color-sync-low)]",
    blink: false
  };
}

function SensorSyncProgressBar({
  value,
  label,
  showPercentage = true,
  blocks = 20,
  blockHeight = 16,
  className = ""
}) {
  const clamped = Math.max(0, Math.min(100, value));
  const filledBlocks = Math.round((clamped / 100) * blocks);
  const { filled, glow, text, blink } = getSensorSyncColor(clamped);

  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <div className="flex items-center justify-between">
        {label ? (
          <span
            className={`text-xs uppercase tracking-[0.2em] font-bold ${text}`}
            style={{ fontFamily: "var(--font-nerv-display)" }}
          >
            {label}
          </span>
        ) : null}
        {showPercentage ? (
          <motion.span
            className={`text-xs font-mono font-bold ${text}`}
            style={{ fontFamily: "var(--font-nerv-mono)" }}
            animate={blink ? { opacity: [1, 0.3, 1] } : {}}
            transition={blink ? { duration: 0.5, repeat: Infinity } : {}}
          >
            {clamped.toFixed(1)}%
          </motion.span>
        ) : null}
      </div>
      <div
        className="flex gap-[2px] bg-nerv-dark-gray border border-nerv-mid-gray p-1"
        role="progressbar"
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {Array.from({ length: blocks }, (_, i) => {
          const isFilled = i < filledBlocks;
          return (
            <motion.div
              key={i}
              className={`
                flex-1
                ${isFilled ? `${filled} ${glow}` : "bg-nerv-black/50 border border-nerv-mid-gray/30"}
              `}
              style={{ height: blockHeight }}
              initial={false}
              animate={isFilled && blink && i >= filledBlocks - 2 ? { opacity: [1, 0.4, 1] } : { opacity: isFilled ? 1 : 0.3 }}
              transition={isFilled && blink && i >= filledBlocks - 2 ? { duration: 0.5, repeat: Infinity, delay: i * 0.05 } : { duration: 0.2 }}
            />
          );
        })}
      </div>
      <div className="flex justify-between text-[9px] font-mono text-nerv-mid-gray px-1">
        <span>000</span>
        <span>025</span>
        <span>050</span>
        <span>075</span>
        <span>100</span>
      </div>
    </div>
  );
}

function parseProcessName(label) {
  const text = String(label || "");
  if (!text || text === "undefined" || text === "null") return "--";
  const match = text.match(/\((.+?)\)/);
  return truncateProcessName(match ? match[1] : text);
}

function truncateProcessName(name, maxLength = 18) {
  const text = String(name || "");
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function buildOperationsLog(sensors, snapshot, topProcessEnabled = false) {
  const time = new Date(snapshot.updatedAt || Date.now()).toLocaleTimeString("zh-CN", { hour12: false });
  const defs = [
    { key: "top-process-cpu", label: "CPU", unit: "%", priority: "CRITICAL" },
    { key: "top-process-memory", label: "MEMORY", unit: "MB", priority: "WARNING" },
    { key: "top-process-gpu", label: "GPU", unit: "%", priority: "CRITICAL" },
    { key: "top-process-download", label: "DOWNLOAD", unit: "KB/s", priority: "NORMAL" },
    { key: "top-process-upload", label: "UPLOAD", unit: "KB/s", priority: "NORMAL" },
    { key: "top-process-disk-read", label: "DISK READ", unit: "KB/s", priority: "NORMAL" },
    { key: "top-process-disk-write", label: "DISK WRITE", unit: "KB/s", priority: "NORMAL" }
  ];

  if (!topProcessEnabled) {
    return defs.map((def) => ({
      time,
      operation: def.label,
      priority: def.priority,
      operator: "--",
      status: "--"
    }));
  }

  return defs.map((def) => {
    const hit = sensors.find((sensor) =>
      String(sensor.id || "").toLowerCase().includes(def.key) &&
      String(sensor.id || "").toLowerCase().startsWith("process:")
    );
    return {
      time,
      operation: def.label,
      priority: def.priority,
      operator: parseProcessName(hit?.name),
      status: hit ? formatValue(hit.value, def.unit) : "--"
    };
  });
}

function sourcePhase(label, error, online) {
  const percentValue = error ? 12 : online ? 72 : 24;
  return phaseRow(label, percentValue, error ? "ERROR" : online ? "ONLINE" : "WAIT");
}

function metricPhase(label, metricValue, max, options = {}) {
  const basePercent = percent(metricValue.value, max);
  const riskPercent = options.invert ? 100 - basePercent : basePercent;
  const displayValue = riskPercent <= 0 && options.offLabel
    ? options.offLabel
    : formatMetric(metricValue);
  return phaseRow(label, basePercent, displayValue, riskPercent);
}

function phaseRow(label, percentValue, value, riskPercentValue = percentValue) {
  const colorClass = riskPercentValue >= 75
    ? "bg-[var(--color-sync-critical)]"
    : riskPercentValue >= 50
      ? "bg-[var(--color-sync-high)]"
      : riskPercentValue >= 25
        ? "bg-[var(--color-sync-mid)]"
        : "bg-[var(--color-sync-low)]";
  const textClass = riskPercentValue >= 75
    ? "text-[var(--color-sync-critical)]"
    : riskPercentValue >= 50
      ? "text-[var(--color-sync-high)]"
      : riskPercentValue >= 25
        ? "text-[var(--color-sync-mid)]"
        : "text-[var(--color-sync-low)]";

  return {
    label,
    percent: Math.max(0, Math.min(100, percentValue)),
    value,
    colorClass,
    textClass
  };
}

function getMagiStatusMeta(status) {
  switch (status) {
    case "accepted":
      return {
        label: "承認",
        text: "#000000",
        accent: "var(--color-sync-orange)",
        soft: "color-mix(in srgb, var(--color-sync-orange) 18%, transparent)",
        border: "color-mix(in srgb, var(--color-sync-orange) 40%, transparent)"
      };
    case "rejected":
      return {
        label: "否定",
        text: "#000000",
        accent: "var(--color-sync-red)",
        soft: "color-mix(in srgb, var(--color-sync-red) 18%, transparent)",
        border: "color-mix(in srgb, var(--color-sync-red) 40%, transparent)"
      };
    case "computing":
      return {
        label: "審議中",
        text: "var(--color-sync-cyan)",
        accent: "var(--color-sync-cyan)",
        soft: "color-mix(in srgb, var(--color-sync-cyan) 16%, transparent)",
        border: "color-mix(in srgb, var(--color-sync-cyan) 34%, transparent)"
      };
    default:
      return {
        label: "待機",
        text: "var(--color-sync-blue-gray)",
        accent: "var(--color-sync-blue-gray)",
        soft: "color-mix(in srgb, var(--color-sync-blue-gray) 12%, transparent)",
        border: "color-mix(in srgb, var(--color-sync-blue-gray) 24%, transparent)"
      };
  }
}

function casperInternetStatus(checks, googleReachable) {
  const externalChecks = (checks || []).filter((check) => check.key !== "lan");
  if (!externalChecks.length) {
    return googleReachable ? "accepted" : "computing";
  }

  const reachableCount = externalChecks.filter((check) => check.reachable).length;
  if (reachableCount === 0) {
    return "rejected";
  }
  if (reachableCount === externalChecks.length) {
    return "accepted";
  }
  return "computing";
}

function magiVerdictStatus(status) {
  return status === "accepted" ? "accepted" : "rejected";
}

function makeMagiCyclePhases() {
  const standbyEnds = uniqueRandomSecondSlots(0, MAGI_STANDBY_MAX_MS, 3);
  const computingDurations = uniqueRandomSecondSlots(0, MAGI_COMPUTING_MAX_MS, 3);
  return {
    melchior: makeMagiBrainPhase(standbyEnds[0], computingDurations[0]),
    balthasar: makeMagiBrainPhase(standbyEnds[1], computingDurations[1]),
    casper: makeMagiBrainPhase(standbyEnds[2], computingDurations[2])
  };
}

function makeMagiRejectedSinceState() {
  return {
    melchior: null,
    balthasar: null,
    casper: null
  };
}

function makeMagiBrainPhase(standbyEnd, computingDuration) {
  return {
    standbyEnd,
    computingEnd: standbyEnd + computingDuration
  };
}

function uniqueRandomSecondSlots(minMs, maxMs, count) {
  const minSecond = Math.ceil(minMs / 1000);
  const maxSecond = Math.floor(maxMs / 1000);
  const slots = [];
  for (let second = minSecond; second <= maxSecond; second += 1) {
    slots.push(second * 1000);
  }

  const shuffled = [...slots].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}

function resolveMagiCycleStatuses(elapsedMs, phases, verdicts, rejectedSinceMs, nowMs) {
  return {
    melchior: resolveMagiBrainCycleStatus("melchior", elapsedMs, phases.melchior, verdicts.melchior, rejectedSinceMs, nowMs),
    balthasar: resolveMagiBrainCycleStatus("balthasar", elapsedMs, phases.balthasar, verdicts.balthasar, rejectedSinceMs, nowMs),
    casper: resolveMagiBrainCycleStatus("casper", elapsedMs, phases.casper, verdicts.casper, rejectedSinceMs, nowMs)
  };
}

function resolveMagiBrainCycleStatus(key, elapsedMs, phase, verdict, rejectedSinceMs, nowMs) {
  if (elapsedMs < phase.standbyEnd) {
    rejectedSinceMs[key] = null;
    return "idle";
  }
  if (elapsedMs < phase.computingEnd) {
    if (verdict === "rejected") {
      rejectedSinceMs[key] ??= nowMs;
    }
    if (rejectedSinceMs[key] != null && nowMs - rejectedSinceMs[key] >= MAGI_COMPUTING_REJECT_DELAY_MS) {
      return "rejected";
    }
    return "computing";
  }
  rejectedSinceMs[key] = null;
  return verdict;
}

function melchiorPowerStatus(metrics, cpuMax, gpuMax) {
  const cpuLimit = cpuMax * 0.8;
  const gpuLimit = gpuMax * 0.8;
  const cpuOver = Number.isFinite(metrics.cpuPower.value) && metrics.cpuPower.value > cpuLimit;
  const gpuOver = Number.isFinite(metrics.gpuPower.value) && metrics.gpuPower.value > gpuLimit;
  return cpuOver || gpuOver ? "rejected" : "accepted";
}

function balthasarTemperatureAlertStatus(sensors, threshold = 85) {
  const hasOverheat = sensors.some((sensor) =>
    sensor.type === "Temperature" &&
    Number.isFinite(sensor.value) &&
    sensor.value > threshold
  );
  return hasOverheat ? "rejected" : "accepted";
}

function metric(sensor, fallbackUnit) {
  return {
    value: sensor ? sensor.value : null,
    unit: sensor?.unit || fallbackUnit
  };
}

function normalizeSensors(sensors) {
  return sensors.map((sensor) => ({
    ...sensor,
    value: toNullableNumber(sensor.value),
    min: toNullableNumber(sensor.min),
    max: toNullableNumber(sensor.max)
  }));
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function pick(sensors, group, type) {
  return sensors
    .filter((sensor) => sensor.group === group && sensor.type === type && Number.isFinite(sensor.value))
    .sort((a, b) => b.value - a.value)[0] || null;
}

function pickPreferred(sensors, group, type, preferredNames) {
  const candidates = sensors
    .filter((sensor) => sensor.group === group && sensor.type === type && Number.isFinite(sensor.value));
  const preferred = candidates.find((sensor) =>
    preferredNames.some((name) => sensor.name.toLowerCase().includes(name.toLowerCase()))
  );
  return preferred || candidates.sort((a, b) => b.value - a.value)[0] || null;
}

function pickByType(sensors, type) {
  return sensors
    .filter((sensor) => sensor.type === type && Number.isFinite(sensor.value))
    .sort((a, b) => b.value - a.value)[0] || null;
}

function pickFanSensors(sensors) {
  const aidaFans = sensors.filter((sensor) =>
    sensor.type === "Fan" &&
    Number.isFinite(sensor.value) &&
    String(sensor.id || "").toLowerCase().startsWith("aida64:")
  );
  const gpuFan =
    aidaFans.find((fan) => fan.name.toLowerCase() === "gpu") ||
    aidaFans.find((fan) => fan.name.toLowerCase().includes("gpu")) ||
    aidaFans.find((fan) => fan.group === "gpu") ||
    sensors.find((sensor) =>
      sensor.type === "Fan" &&
      Number.isFinite(sensor.value) &&
      sensor.group === "gpu" &&
      String(sensor.id || "").toLowerCase().startsWith("aida64:")
    ) ||
    null;
  const cpuFan =
    aidaFans.find((fan) => fan.name.toLowerCase() === "cpu") ||
    aidaFans.find((fan) => fan.name.toLowerCase().includes("cpu")) ||
    aidaFans.find((fan) => fan.group === "cpu") ||
    sensors.find((sensor) =>
      sensor.type === "Fan" &&
      Number.isFinite(sensor.value) &&
      sensor.group === "cpu" &&
      String(sensor.id || "").toLowerCase().startsWith("aida64:")
    ) || null;

  return [gpuFan, cpuFan].filter(Boolean);
}

function pickSsdTemperatureSensors(sensors) {
  const storageTemps = sensors.filter((sensor) =>
    sensor.group === "storage" &&
    sensor.type === "Temperature" &&
    Number.isFinite(sensor.value)
  );
  const kp260 = storageTemps.find((sensor) => sensor.name.toLowerCase().includes("kp260"));
  const gm7000 = storageTemps.find((sensor) => {
    const name = sensor.name.toLowerCase();
    return name.includes("gm7000") || name.includes("gp7000");
  });
  const selected = [kp260, gm7000].filter(Boolean);

  return selected.length ? selected : storageTemps.slice(0, 2);
}

function pickMemoryData(sensors, names) {
  return sensors.find((sensor) => {
    if (sensor.group !== "memory" || sensor.type !== "Data" || !Number.isFinite(sensor.value)) {
      return false;
    }

    const name = sensor.name.toLowerCase();
    if (name.includes("virtual") || name.includes("speed") || name.includes("timing")) {
      return false;
    }

    return names.some((candidate) => name.includes(candidate));
  }) || null;
}

function pickStorageData(sensors, names) {
  return sensors.find((sensor) => {
    if (sensor.group !== "storage" || sensor.type !== "Data" || !Number.isFinite(sensor.value)) {
      return false;
    }

    const name = sensor.name.toLowerCase();
    return names.some((candidate) => name.includes(candidate));
  }) || null;
}

function pickVideoMemoryData(sensors) {
  return sensors.find((sensor) =>
    sensor.group === "gpu" &&
    sensor.type === "Data" &&
    Number.isFinite(sensor.value) &&
    sensor.name.toLowerCase().includes("free video memory")
  ) || null;
}

function pickVideoMemoryUsage(sensors) {
  return sensors.find((sensor) =>
    sensor.group === "gpu" &&
    sensor.type === "Load" &&
    Number.isFinite(sensor.value) &&
    sensor.name.toLowerCase().includes("video memory")
  ) || null;
}

function pickVolumeData(sensors) {
  return sensors.find((sensor) => {
    if (!Number.isFinite(sensor.value)) {
      return false;
    }

    const text = `${sensor.name || ""} ${sensor.type || ""} ${sensor.hardwareName || ""}`.toLowerCase();
    return text.includes("volume") || text.includes("audio");
  }) || null;
}

function readMusicInfo(sensors) {
  const track = readMusicText(sensors, "music:title");
  const artist = readMusicText(sensors, "music:artist");
  const position = readMusicSeconds(sensors, "music:position");
  const duration = readMusicSeconds(sensors, "music:duration");
  const remainTime = Number.isFinite(position) && Number.isFinite(duration) && duration >= position
    ? formatDuration(duration - position)
    : "--";
  return {
    track,
    artist,
    remainTime
  };
}

function readMusicText(sensors, id) {
  const hit = sensors.find((sensor) => String(sensor.id || "").toLowerCase() === id);
  if (!hit?.name) {
    return "--";
  }
  const match = String(hit.name).match(/\((.*)\)\s*$/);
  const value = match ? match[1] : "--";
  return value && value.trim() ? value.trim() : "--";
}

function readMusicSeconds(sensors, id) {
  const hit = sensors.find((sensor) => String(sensor.id || "").toLowerCase() === id);
  return Number.isFinite(hit?.value) ? hit.value : null;
}

function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return "--";
  }
  const seconds = Math.round(totalSeconds);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function pickNetworkRate(sensors, direction) {
  const candidates = sensors.filter((sensor) => {
    if (!Number.isFinite(sensor.value)) {
      return false;
    }

    const text = `${sensor.id || ""} ${sensor.name || ""} ${sensor.hardwareName || ""}`.toLowerCase();
    if (text.includes("total")) {
      return false;
    }

    const isNetwork = sensor.group === "network" ||
      sensor.type === "NetworkRate" ||
      text.includes("network") ||
      text.includes("nic") ||
      text.includes("lan") ||
      text.includes("wlan");

    if (!isNetwork) {
      return false;
    }

    return direction === "up"
      ? (text.includes("upload rate") || text.includes("up rate") || text.includes("uprate") || text.includes("send rate"))
      : (text.includes("download rate") || text.includes("down rate") || text.includes("dnrate") || text.includes("dlrate") || text.includes("receive rate"));
  });

  return candidates.sort((a, b) => b.value - a.value)[0] || null;
}

function fallbackConnectivityChecks() {
  return [
    { key: "google", label: "GOOGLE", target: "https://www.google.com/generate_204", reachable: false, latencyMs: null, statusCode: null, error: "not checked" },
    { key: "lan", label: "LAN 6.100", target: "192.168.6.100", reachable: false, latencyMs: null, statusCode: null, error: "not checked" },
    { key: "bilibili", label: "BILIBILI", target: "https://www.bilibili.com/", reachable: false, latencyMs: null, statusCode: null, error: "not checked" },
    { key: "github", label: "GITHUB", target: "https://github.com/", reachable: false, latencyMs: null, statusCode: null, error: "not checked" },
    { key: "openai", label: "OPENAI", target: "https://openai.com/", reachable: false, latencyMs: null, statusCode: null, error: "not checked" },
    { key: "claude", label: "CLAUDE", target: "https://claude.ai/", reachable: false, latencyMs: null, statusCode: null, error: "not checked" }
  ];
}

function connectivityNodeName(check) {
  if (check.key === "lan") {
    return "LAN";
  }
  if (check.key === "bilibili") {
    return "BILIBILI";
  }
  const text = `${check.label || ""} ${check.target || ""}`.toLowerCase();
  if (text.includes("bilibili")) return "BILIBILI";
  if (text.includes("google")) return "GOOGLE";
  if (text.includes("github")) return "GITHUB";
  if (text.includes("openai")) return "OPENAI";
  if (text.includes("claude")) return "CLAUDE";
  return (check.label || "NODE").toUpperCase();
}

function compactNodeName(nodeName) {
  return String(nodeName || "").toUpperCase() === "BILIBILI" ? "BILI" : nodeName;
}

function compactTarget(target) {
  if (!target) return "N/A";
  const raw = String(target).trim();
  const short = raw
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/.*$/, "");
  if (short.length <= 18) return short.toUpperCase();
  return `${short.slice(0, 15).toUpperCase()}...`;
}

function compactError(error) {
  if (!error) return "N/A";
  const text = String(error).toUpperCase();
  if (text.includes("TIMEOUT")) return "TIMEOUT";
  if (text.includes("ECONNREFUSED")) return "REFUSED";
  if (text.includes("ENOTFOUND")) return "DNS";
  if (text.includes("HTTP")) {
    const code = text.match(/HTTP\D*(\d{3})/);
    return code ? `HTTP${code[1]}` : "HTTP";
  }
  if (text.length <= 16) return text;
  return `${text.slice(0, 13)}...`;
}

const RELAY_MARKER_OPEN = "[[nerv:";
const RELAY_MARKER_CLOSE = "]]";
const RELAY_NORMAL_TEXT_STYLE = { color: "var(--color-sync-blue-gray)", fontWeight: 600 };
const RELAY_EMPHASIS_FONT_WEIGHT = 900;

function renderRelayLogTokenLine(line) {
  const text = String(line || "");
  const segments = parseRelayMarkedSegments(text);

  return segments.flatMap((segment, segmentIndex) => {
    if (segment.tone) {
      return (
        <span key={`tone-${segmentIndex}`} style={{ ...RELAY_NORMAL_TEXT_STYLE, ...relayToneStyle(segment.tone) }}>
          {segment.text}
        </span>
      );
    }

    const chunks = segment.text.split(
      /(\baccepted\b|\brejected\b|\bcomputing\b|\bidle\b|\btimeout\b|\b\d+(?:\.\d+)?\s*°C\b)/ig
    );

    return chunks.map((chunk, chunkIndex) => {
      const style = relayLogStatusStyle(chunk, chunks[chunkIndex + 1]);
      if (!style) {
        return renderRelayPlainChunk(chunk, `plain-${segmentIndex}-${chunkIndex}`);
      }

      return (
        <span key={`styled-${segmentIndex}-${chunkIndex}`} style={style}>
          {chunk}
        </span>
      );
    });
  });
}

function relayLogStatusStyle(token, nextChunk = "") {
  const raw = String(token || "");
  const value = raw.toLowerCase();
  if (value === "accepted") {
    return { color: "var(--color-sync-orange)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  if (value === "rejected") {
    return { color: "var(--color-sync-red)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  if (value === "computing") {
    return { color: "var(--color-sync-cyan)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  if (value === "idle" || value === "standby") {
    return { color: "var(--color-sync-blue-gray)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  if (value === "timeout") {
    return { color: "var(--color-nerv-red)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  if (/^\d+(?:\.\d+)?\s*°c$/i.test(raw.trim())) {
    if (String(nextChunk || "").trimStart().toLowerCase().startsWith("threshold")) {
      return null;
    }
    return { color: "var(--color-nerv-red)", fontWeight: RELAY_EMPHASIS_FONT_WEIGHT };
  }
  return null;
}

function renderRelayPlainChunk(chunk, keyPrefix) {
  const parts = String(chunk || "").split(/(\bstandby\b)/ig);
  if (parts.length === 1) {
    return (
      <span key={keyPrefix} style={RELAY_NORMAL_TEXT_STYLE}>
        {chunk}
      </span>
    );
  }

  return parts.map((part, index) => {
    const style = relayLogStatusStyle(part);
    return (
      <span key={`${keyPrefix}-${index}`} style={style || RELAY_NORMAL_TEXT_STYLE}>
        {part}
      </span>
    );
  });
}

function formatMagiLogStatus(status) {
  return status === "idle" ? "standby" : status;
}

function parseRelayMarkedSegments(text) {
  const segments = [];
  let cursor = 0;
  let activeTone = null;

  while (cursor < text.length) {
    const markerStart = text.indexOf(RELAY_MARKER_OPEN, cursor);
    if (markerStart < 0) {
      segments.push({ text: text.slice(cursor), tone: activeTone });
      break;
    }

    if (markerStart > cursor) {
      segments.push({ text: text.slice(cursor, markerStart), tone: activeTone });
    }

    const markerEnd = text.indexOf(RELAY_MARKER_CLOSE, markerStart);
    if (markerEnd < 0) {
      segments.push({ text: text.slice(markerStart), tone: activeTone });
      break;
    }

    const marker = text.slice(markerStart + RELAY_MARKER_OPEN.length, markerEnd);
    activeTone = marker.startsWith("/") ? null : marker;
    cursor = markerEnd + RELAY_MARKER_CLOSE.length;
  }

  return segments.filter((segment) => segment.text.length > 0);
}

function relayToneStyle(tone) {
  switch (tone) {
    case "scope":
      return { color: "var(--color-nerv-white)" };
    default:
      return null;
  }
}

function getRelayVisibleLength(line) {
  return String(line || "").replace(/\[\[nerv:[^\]]+\]\]/g, "").length;
}

function sliceRelayLineVisible(line, visibleLength) {
  const text = String(line || "");
  const maxVisible = Math.max(0, visibleLength);
  let visibleCount = 0;
  let index = 0;
  let result = "";
  const openTones = [];

  while (index < text.length && visibleCount < maxVisible) {
    if (text.startsWith(RELAY_MARKER_OPEN, index)) {
      const markerEnd = text.indexOf(RELAY_MARKER_CLOSE, index);
      if (markerEnd < 0) {
        break;
      }

      const marker = text.slice(index + RELAY_MARKER_OPEN.length, markerEnd);
      const markerText = text.slice(index, markerEnd + RELAY_MARKER_CLOSE.length);
      result += markerText;
      if (marker.startsWith("/")) {
        openTones.pop();
      } else {
        openTones.push(marker);
      }
      index = markerEnd + RELAY_MARKER_CLOSE.length;
      continue;
    }

    result += text[index];
    visibleCount += 1;
    index += 1;
  }

  while (index < text.length && text.startsWith(RELAY_MARKER_OPEN, index)) {
    const markerEnd = text.indexOf(RELAY_MARKER_CLOSE, index);
    if (markerEnd < 0) {
      break;
    }

    const marker = text.slice(index + RELAY_MARKER_OPEN.length, markerEnd);
    const markerText = text.slice(index, markerEnd + RELAY_MARKER_CLOSE.length);
    result += markerText;
    if (marker.startsWith("/")) {
      openTones.pop();
    } else {
      openTones.push(marker);
    }
    index = markerEnd + RELAY_MARKER_CLOSE.length;
  }

  for (let toneIndex = openTones.length - 1; toneIndex >= 0; toneIndex -= 1) {
    result += `${RELAY_MARKER_OPEN}/${openTones[toneIndex]}${RELAY_MARKER_CLOSE}`;
  }

  return result;
}

function appendRelayLines(existing, incoming, limit = 50) {
  return [...existing, ...incoming].slice(-limit);
}

function commonPrefixLineCount(a, b) {
  const minLength = Math.min(a.length, b.length);
  let index = 0;
  while (index < minLength && a[index] === b[index]) {
    index += 1;
  }
  return index;
}

function formatRelayDmesgLine(level, scope, message, timestampInput) {
  const timestamp = timestampInput ? new Date(timestampInput) : new Date();
  const seconds = timestamp.getHours() * 3600 + timestamp.getMinutes() * 60 + timestamp.getSeconds();
  const millis = timestamp.getMilliseconds();
  const bracketTs = `${String(seconds).padStart(5, "0")}.${String(millis).padStart(3, "0")}`;
  const rawScope = String(scope || "relay");
  const scopeLabel = rawScope.toLowerCase() === "magi" ? "MAGI" : rawScope.toLowerCase();
  const taggedScope = `${RELAY_MARKER_OPEN}scope${RELAY_MARKER_CLOSE}${scopeLabel}${RELAY_MARKER_OPEN}/scope${RELAY_MARKER_CLOSE}`;
  return `[${bracketTs}] ${String(level || "info").toUpperCase()} ${taggedScope}: ${String(message || "")}`;
}

function pickFrameMetric(sensors, kind) {
  const candidates = sensors.filter((sensor) => {
    if (!Number.isFinite(sensor.value)) {
      return false;
    }

    const text = `${sensor.id || ""} ${sensor.name || ""} ${sensor.type || ""} ${sensor.hardwareName || ""}`.toLowerCase();
    return kind === "fps"
      ? sensor.type === "FrameRate" || text.includes("fps") || text.includes("frame rate") || text.includes("framerate")
      : sensor.type === "FrameTime" || text.includes("frame time") || text.includes("frametime");
  });

  return candidates.sort((a, b) => b.value - a.value)[0] || null;
}

function appendTraceSample(samples, sample) {
  if (!sample.time || samples[samples.length - 1]?.time === sample.time) {
    return samples;
  }

  return [...samples, sample].slice(-tracePointLimit);
}

function duplicateLastTraceTick(history, time) {
  return {
    thermal: duplicateLastTraceSeries(history.thermal, time),
    network: duplicateLastTraceSeries(history.network, time),
    frame: duplicateLastTraceSeries(history.frame, time),
    fans: duplicateLastTraceSeries(history.fans, time),
    ssd: duplicateLastTraceSeries(history.ssd, time),
    usage: duplicateLastTraceSeries(history.usage, time)
  };
}

function duplicateLastTraceSeries(samples, time) {
  const last = samples.at(-1);
  if (!last || !time || last.time === time) {
    return samples;
  }

  return [...samples, { ...last, time }].slice(-tracePointLimit);
}

function positiveTracePaths(samples, key, maxValue, width, height, clampToEdge = false) {
  const points = tracePoints(samples, key, maxValue, width, height, clampToEdge);
  return smoothPathSegments(points);
}

function tracePoints(samples, key, maxValue, width, height, clampToEdge) {
  const topPadding = clampToEdge ? 0 : 8;
  const baselineY = height - 2;
  const usableHeight = Math.max(1, baselineY - topPadding);
  const horizontalPadding = 0;
  const drawableWidth = width - horizontalPadding * 2;
  const count = Math.max(1, tracePointLimit - 1);

  return samples.map((sample, index) => {
    const value = sample[key];
    if (!Number.isFinite(value)) {
      return null;
    }

    const x = horizontalPadding + drawableWidth - ((samples.length - 1 - index) / count) * drawableWidth;
    const normalized = Math.max(0, Math.min(1, Math.max(0, value) / maxValue));
    const y = baselineY - normalized * usableHeight;
    return { x, y };
  });
}

function smoothPathSegments(points) {
  const segments = [];
  let segment = [];

  points.forEach((point) => {
    if (!point) {
      if (segment.length) {
        segments.push(smoothPath(segment));
        segment = [];
      }
      return;
    }

    segment.push(point);
  });

  if (segment.length) {
    segments.push(smoothPath(segment));
  }

  return segments.filter(Boolean);
}

function smoothPath(points) {
  if (points.length === 0) {
    return "";
  }
  if (points.length === 1) {
    const point = points[0];
    return `M ${point.x.toFixed(1)} ${point.y.toFixed(1)} L ${(point.x + 0.1).toFixed(1)} ${point.y.toFixed(1)}`;
  }

  let path = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let index = 0; index < points.length - 1; index++) {
    const current = points[index];
    const next = points[index + 1];
    const midX = (current.x + next.x) / 2;
    path += ` Q ${current.x.toFixed(1)} ${current.y.toFixed(1)} ${midX.toFixed(1)} ${((current.y + next.y) / 2).toFixed(1)}`;
  }

  const last = points[points.length - 1];
  path += ` T ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return path;
}

function dynamicTraceMax(samples, fallback, keys = ["a", "b"]) {
  const values = samples
    .flatMap((sample) => keys.map((key) => sample[key]))
    .filter((value) => Number.isFinite(value));
  const peak = Math.max(fallback, ...values);
  const scaled = peak * 1.25;

  if (scaled <= 128) {
    return 128;
  }
  if (scaled <= 1024) {
    return Math.ceil(scaled / 128) * 128;
  }
  return Math.ceil(scaled / 1024) * 1024;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function percent(value, max) {
  if (!Number.isFinite(value) || max <= 0) {
    return 0;
  }
  return Math.round(Math.min(100, Math.max(0, (value / max) * 100)));
}

function formatMetric(metricValue) {
  return formatValue(metricValue.value, metricValue.unit);
}

function compactLabel(value) {
  return String(value || "")
    .replace("Chassis #", "CH")
    .replace("Frame Time", "FT")
    .toUpperCase();
}

function ssdLegendName(name) {
  const text = String(name || "");
  if (text.toLowerCase().includes("kp260")) {
    return "KP260";
  }
  if (text.toLowerCase().includes("gm7000") || text.toLowerCase().includes("gp7000")) {
    return "GM7K";
  }
  return text;
}

function formatValue(value, unit) {
  if (!Number.isFinite(value)) {
    return "--";
  }
  if (unit === "C") {
    return `${value.toFixed(0)} °C`;
  }
  if (unit === "%") {
    if (value < 1) {
      return `${value.toFixed(2)}%`;
    }
    if (value < 10) {
      return `${value.toFixed(1)}%`;
    }
    return `${value.toFixed(0)}%`;
  }
  if (unit === "MHz" && value >= 1000) {
    return `${(value / 1000).toFixed(2)} GHz`;
  }
  if (unit === "GB") {
    return `${value.toFixed(0)} GB`;
  }
  if (unit === "MB" && value >= 1024) {
    return `${(value / 1024).toFixed(1)} GB`;
  }
  if (unit === "MB") {
    return `${value.toFixed(0)} MB`;
  }
  if (unit === "RPM") {
    return `${value.toFixed(0)} RPM`;
  }
  if (unit === "FPS") {
    return `${value.toFixed(0)} FPS`;
  }
  if (unit === "ms") {
    return `${value.toFixed(1)} ms`;
  }
  if (unit === "KB/s") {
    return value >= 1024 ? `${(value / 1024).toFixed(1)} MB/s` : `${value.toFixed(0)} KB/s`;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit || ""}`.trim();
}

function formatAxisValue(value, unit) {
  if (unit === "KB/s") {
    return value >= 1024 ? `${(value / 1024).toFixed(0)}M` : `${value.toFixed(0)}K`;
  }
  if (unit === "C") {
    return `${value.toFixed(0)}`;
  }
  if (unit === "frame") {
    return `${value.toFixed(0)}`;
  }
  return value.toFixed(0);
}

function hexToGlow(color) {
  if (color.toUpperCase() === "#00FFFF") {
    return "rgba(0, 255, 255, 0.5)";
  }
  if (color.toUpperCase() === "#FF00FF") {
    return "rgba(255, 0, 255, 0.5)";
  }
  if (color.toUpperCase() === "#FF0000") {
    return "rgba(255, 0, 0, 0.5)";
  }
  return color;
}

function makeOfflineSnapshot(error) {
  return {
    updatedAt: new Date().toISOString(),
    isAdministrator: false,
    sourceName: "OFFLINE",
    sensorCount: 0,
    googleReachable: false,
    internetError: "not checked",
    connectivityChecks: fallbackConnectivityChecks(),
    aida64Error: null,
    afterburnerError: null,
    error,
    sensors: []
  };
}

createRoot(document.getElementById("root")).render(<App />);
