"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import {
  ArrowDownRight,
  ArrowUpRight,
  CaretRight,
  Minus,
  TrendUp,
} from "@phosphor-icons/react";
import type { CSSProperties } from "react";
import type { BiasResult } from "@/lib/types";
import type { BoardTile } from "@/lib/market-board";
import { marketIsOpen } from "@/lib/marketIsOpen";
import { biasWord, convictionLabel } from "@/lib/market-factors";
import { ageHours, ageLabel, FRESH_NEWS_HOURS } from "@/lib/freshness";
import { formatCountdown, type DeskContext } from "@/lib/desk-context";
import { gradeLabel, type TrackRecord } from "@/lib/signals/track-record";

function formatSignedTape(change: number | null, unit: "%" | "pp"): string {
  if (change === null) return "—";
  const sign = change > 0 ? "+" : "";
  return `${sign}${change.toFixed(2)}${unit}`;
}

function formatDeskRange(room: DeskContext["room"]): { text: string; alert: boolean } {
  if (room.status === "unavailable" || room.positionPct === null) {
    return { text: "24h —", alert: false };
  }
  const pct = Math.round(room.positionPct);
  if (room.extended) {
    const edgeLabel = room.edge === "high" ? "High ext." : room.edge === "low" ? "Low ext." : "Tight";
    return { text: `24h ${pct}% · ${edgeLabel}`, alert: true };
  }
  return { text: `24h ${pct}%`, alert: false };
}

function formatDeskEvent(
  eventRisk: DeskContext["eventRisk"],
  nowMs: number,
  outdated: boolean,
): { text: string; alert: boolean } {
  if (outdated) return { text: "Events outdated", alert: true };
  if (eventRisk.status === "clear") return { text: "Clear 4h", alert: false };
  if (eventRisk.status === "unverified") return { text: "Cal unverified", alert: true };
  const next = eventRisk.nextEvent;
  if (!next) return { text: eventRisk.label, alert: true };
  const countdown = formatCountdown(next.time, nowMs);
  return { text: countdown ? `${next.title} ${countdown}` : next.title, alert: true };
}

/** Measured at the read's issue time, which refreshes every five minutes, so cards need no ticking clock. */
function newsAge(forecast: NonNullable<BiasResult["forecast"]>): string {
  const latest = forecast.latestNewsAt;
  if (!latest || ageHours(latest, forecast.issuedAt) > FRESH_NEWS_HOURS) return `No news in ${FRESH_NEWS_HOURS} h`;
  return `Newest news ${ageLabel(latest, forecast.issuedAt)}`;
}

/** Every row shares one scale, so a small move never looks like a large one. */
function BiasHistory({ data, scale }: { data: BiasResult; scale: number }) {
  const scores = data.history.slice(-7).map((item) => item.biasScore);
  if (scores.length < 2)
    return (
      <div className="bias-history-empty">
        Bias history builds with daily snapshots.
      </div>
    );
  const y = (score: number) =>
    22 - (Math.max(-scale, Math.min(scale, score)) / scale) * 20;
  const line = scores
    .map(
      (score, i) =>
        `${i === 0 ? "M" : "L"}${(i * 240) / (scores.length - 1)} ${y(score)}`,
    )
    .join(" ");
  return (
    <svg
      className="bias-history"
      viewBox="0 0 240 44"
      preserveAspectRatio="none"
      role="img"
      aria-label={`${data.symbol} historical bias scores: ${scores.join(", ")}`}
    >
      <path d="M0 22H240" className="chart-zero" />
      <path d={line} className="chart-line" />
    </svg>
  );
}

export default function MarketCard({
  data,
  tile,
  onNavigate,
  index = 0,
  historyScale = 100,
  outdated = false,
  trackRecord = null,
  now = 0,
}: {
  data: BiasResult;
  /** Board placement; on wide screens the tile's size follows its conviction. */
  tile?: BoardTile;
  /** Runs just before the card opens the market's full analysis page. */
  onNavigate?: () => void;
  index?: number;
  historyScale?: number;
  /** The read could not be refreshed; conviction must not be presented as current. */
  outdated?: boolean;
  /** Measured signal results; "High probability" shows only when a grade has earned it. */
  trackRecord?: TrackRecord | null;
  /** Shared dashboard clock (ms) for live countdowns and forecast-expiry detection. */
  now?: number;
}) {
  const expiresMs = data.forecast ? Date.parse(data.forecast.expiresAt) : NaN;
  const expired = !!now && Number.isFinite(expiresMs) && now > expiresMs;
  const isOutdated = outdated || expired;
  const matchedTrackRecord = trackRecord && data.forecast?.modelVersion && trackRecord.version === data.forecast.modelVersion
    ? trackRecord
    : null;
  const gradeDetail = !isOutdated && data.grade && data.grade.grade !== "none"
    ? gradeLabel(data.grade, matchedTrackRecord?.overall[data.grade.grade]).detail
    : "";
  const noCall = data.grade?.grade === "none";
  const desk = data.forecast?.deskContext;
  const deskId = desk ? `desk-${data.symbol}` : undefined;
  const [flip, setFlip] = useState<string | null>(null);
  const reduce = useReducedMotion();
  const positive = data.direction.includes("bullish");
  const negative = data.direction.includes("bearish");
  const tone = positive ? "positive" : negative ? "negative" : "neutral";
  const open = marketIsOpen(data.symbol);
  const bias = biasWord(data.direction);
  // Strength of the news and macro lean; the full analysis page holds the reasons.
  const strength = data.direction === "neutral" ? null : Math.abs(Math.round(data.biasPercent));
  // Signal-bar meter: empty when there is no lean, no actionable call, or an outdated graded read.
  const level = data.direction === "neutral" || noCall || (isOutdated && !!data.grade)
    ? 0
    : data.conviction === "high" ? 3 : data.conviction === "medium" ? 2 : 1;
  const DirectionIcon = positive
    ? ArrowUpRight
    : negative
      ? ArrowDownRight
      : Minus;
  const labelText = isOutdated && data.grade ? "Outdated read" : convictionLabel(data);
  const accessibleStatus = isOutdated && data.grade
    ? "outdated read, refresh before trading"
    : noCall
      ? "no macro call, trade technicals"
      : `${labelText.toLowerCase()}${data.signal === "neutral" ? ", no buy or sell call" : ""}${isOutdated ? ", outdated read" : ""}`;
  const dxyOpp = desk?.tape.dxy.alignment === "opposes";
  const yieldsOpp = desk?.tape.yields.alignment === "opposes";
  const rangeSummary = desk ? formatDeskRange(desk.room) : null;
  const clockMs = now || (data.forecast ? Date.parse(data.forecast.issuedAt) : 0);
  const eventSummary = desk && data.forecast ? formatDeskEvent(desk.eventRisk, clockMs, isOutdated) : null;

  useEffect(() => {
    try {
      const key = `mf-direction-${data.forecast?.modelVersion ?? data.alignment?.modelVersion ?? "legacy"}-${data.symbol}`;
      const previous = sessionStorage.getItem(key);
      if (previous && previous !== data.direction) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- compare the previous session snapshot after hydration
        setFlip(previous.replaceAll("_", " "));
      }
      sessionStorage.setItem(key, data.direction);
    } catch {
      /* The card remains usable when browser storage is unavailable. */
    }
  }, [data.symbol, data.direction, data.alignment?.modelVersion, data.forecast?.modelVersion]);

  return (
    <motion.article
      layout={reduce ? false : "position"}
      initial={reduce ? false : { opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{
        duration: reduce ? 0 : 0.3,
        delay: reduce ? 0 : index * 0.045,
      }}
      className={`market-card tone-${tone}`}
      data-conviction={data.conviction}
      data-outdated={isOutdated || undefined}
      data-size={tile?.size}
      style={
        tile
          ? ({
              "--tile-col": `${tile.col} / span ${tile.colSpan}`,
              "--tile-row": `${tile.row} / span ${tile.rowSpan}`,
            } as CSSProperties)
          : undefined
      }
    >
      <Link
        href={`/markets/${data.symbol}`}
        onClick={onNavigate}
        className="market-card-main"
        aria-label={`${data.symbol}: ${bias}${strength === null ? "" : `, ${strength}% strength`}, ${accessibleStatus}. View full analysis.`}
        aria-describedby={deskId}
      >
        <span className="market-id">
          <h3>{data.symbol}</h3>
          <span className="market-name">
            <span>{data.name}</span>
            {!open && <span>Closed</span>}
          </span>
        </span>
        <span className="market-score is-bias">
          <DirectionIcon
            size="0.6em"
            weight="bold"
            className="score-direction-icon"
            aria-hidden="true"
          />
          {bias}
        </span>
        <span className="market-percent">
          {strength === null ? "—" : strength}
          {strength !== null && <small>%</small>}
        </span>
        <span className="market-read">
          <span className="market-direction">
            <span className="conviction-meter" data-level={level} aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            {labelText}
            {isOutdated ? (
              <span className="market-window is-outdated">Outdated</span>
            ) : (
              data.forecast && <span className="market-window">4h</span>
            )}
          </span>
          {data.forecast && (
            <span className="market-meta" data-proven={gradeDetail.startsWith('High probability') || undefined}>
              {isOutdated
                ? "Outdated · refresh before trading"
                : noCall
                  ? `Trade technicals · ${newsAge(data.forecast)}`
                  : `${gradeDetail ? `${gradeDetail} · ` : ''}${newsAge(data.forecast)}`}
            </span>
          )}
        </span>
        {desk && rangeSummary && eventSummary && (
          <span id={deskId} className="market-desk-strip">
            <span className={`market-desk-item${dxyOpp ? " is-alert" : ""}`}>
              DXY {formatSignedTape(desk.tape.dxy.change, "%")}{dxyOpp ? " Opp" : desk.tape.dxy.alignment === "supports" ? " Sup" : ""}
            </span>
            <span className={`market-desk-item${yieldsOpp ? " is-alert" : ""}`}>
              10Y {formatSignedTape(desk.tape.yields.change, "pp")}{yieldsOpp ? " Opp" : desk.tape.yields.alignment === "supports" ? " Sup" : ""}
            </span>
            <span className={`market-desk-item${rangeSummary.alert ? " is-alert" : ""}`}>
              {rangeSummary.text}
            </span>
            <span className={`market-desk-item${eventSummary.alert ? " is-alert" : ""}`}>
              {eventSummary.text}
            </span>
          </span>
        )}
        {!data.forecast && <BiasHistory data={data} scale={historyScale} />}
        <CaretRight
          size={16}
          className="market-card-caret"
          aria-hidden="true"
        />
      </Link>
      {flip && (
        <Link
          href={`/markets/${data.symbol}`}
          className="flip-notice"
          aria-label={`${data.symbol} bias changed from ${flip}. View analysis.`}
          onClick={() => {
            setFlip(null);
            onNavigate?.();
          }}
        >
          <TrendUp size={15} aria-hidden="true" />
          <span className="flip-text">Bias changed from {flip}. View analysis.</span>
          <span className="flip-short">Changed</span>
        </Link>
      )}
    </motion.article>
  );
}
