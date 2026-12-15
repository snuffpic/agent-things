'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { readConfiguredLang, getUi } = require('./i18n.cjs');
const { createPresentation } = require('./ui-foundation.cjs');
const PACKAGE_VERSION = require('../package.json').version;

const presentationHelper = createPresentation('zh');

function readAntigravityConfiguredAccent({ isDark = false } = {}) {
  const defaultPrimary = isDark ? '#2F71E3' : '#2F75C3';
  try {
    const configPath = path.join(os.homedir(), '.gemini', 'config', 'config.json');
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const settings = cfg?.userSettings || {};
      const seeds = isDark ? settings.customThemeSeedsDark : settings.customThemeSeedsLight;
      const customPrimary = seeds?.primary;
      if (customPrimary) return customPrimary;
    }
  } catch (_) {}
  return defaultPrimary;
}

const colors = {
  unstarted: '#9098a2',
  unfinished: '#c89b38',
  completed: '#548eea',
  pushed: '#a17be3',
};

const defaultUi = getUi('zh');
const labels = defaultUi.labels;
const taskLabels = defaultUi.taskLabels;

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function renderSvgRing(progress, state, loading = false) {
  const color = colors[state] || colors.unstarted;
  const radius = 10;
  const strokeWidth = 1.6;
  const hasProgress = progress !== null && progress !== undefined && Number.isFinite(progress);
  const progVal = hasProgress ? Math.max(0, Math.min(100, progress)) : 0;

  let piePath = '';
  if (hasProgress && progVal > 0) {
    const angle = (progVal / 100) * Math.PI * 2;
    const x = (12 + 7.4 * Math.sin(angle)).toFixed(2);
    const y = (12 - 7.4 * Math.cos(angle)).toFixed(2);
    piePath = progVal === 100
      ? `<path d="M12 4.6a7.4 7.4 0 1 1 0 14.8a7.4 7.4 0 1 1 0-14.8" fill="${color}" class="progress-pie"/>`
      : `<path d="M12 12L12 4.6A7.4 7.4 0 ${progVal > 50 ? 1 : 0} 1 ${x} ${y}Z" fill="${color}" class="progress-pie"/>`;
  }

  const isHundred = progVal === 100;
  const fontSize = isHundred ? '5.8px' : '6.4px';
  const letterSpacing = isHundred ? '-0.3px' : '-0.2px';
  const textVal = hasProgress ? `${progVal}%` : '—';

  return `
    <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true" style="overflow:visible">
      <circle cx="12" cy="12" r="${radius}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" opacity="${hasProgress ? '1' : '0.85'}"/>
      ${piePath}
      <text x="12" y="12.4" text-anchor="middle" dominant-baseline="middle" fill="${color}" class="${hasProgress ? '' : 'progress-unknown'}" style="font:600 ${fontSize} -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:${letterSpacing};font-variant-numeric:tabular-nums">${textVal}</text>
    </svg>
  `.trim();
}

function renderAntigravityCardHtml({
  title,
  conversationId = '',
  record = null,
  tasks = [],
  summary = '',
  revision = 0,
  connection = null,
  lang = readConfiguredLang(),
} = {}) {
  const ui = getUi(lang);
  const { t, labels: uiLabels, taskLabels: uiTaskLabels, strings: uiStrings, updateBannerState } = ui;
  const clientI18n = { ...uiStrings };
  delete clientI18n.defaultDocTitle;
  const resolvedTitle = title || t('defaultSessionTitle');
  const htmlLang = ui.lang === 'en' ? 'en' : 'zh-CN';
  const state = record?.state || (record?.progress === 100 ? 'completed' : record?.progress > 0 ? 'unfinished' : 'unstarted');
  const progress = record?.progress ?? null;
  const note = record?.note || '';
  const stateColor = colors[state] || colors.unstarted;
  const stateLabel = uiLabels[state] || uiLabels.unstarted;
  const sourceLabel = record?.source === 'analysis' ? t('sourceAuto') : t('sourceManual');
  const updatedDate = record?.updatedAt ? new Date(record.updatedAt) : new Date();
  const timestampStr = `${updatedDate.getMonth() + 1}/${updatedDate.getDate()} ${String(updatedDate.getHours()).padStart(2, '0')}:${String(updatedDate.getMinutes()).padStart(2, '0')}`;

  const allTasks = Array.isArray(tasks) ? tasks : [];
  const uncompletedTasks = allTasks.filter(task => task.status !== 'done');
  const completedTasks = allTasks.filter(task => task.status === 'done');
  const totalCount = allTasks.length;
  const doneCount = completedTasks.length;
  const totalsText = totalCount > 0 ? t('totalsPattern', { done: doneCount, total: totalCount }) : t('noTasksYet');
  const summaryText = summary || record?.note || '';

  const configJson = JSON.stringify({
    origin: connection?.origin || 'http://127.0.0.1:29888',
    conversationId,
    title: resolvedTitle,
    lang: ui.lang,
    loadToken: connection?.loadToken || null,
    packageVersion: PACKAGE_VERSION,
  });

  const lightAccentPalette = presentationHelper.resolveAccentPalette(readAntigravityConfiguredAccent({ isDark: false }), { isDark: false, fallback: '#2F75C3' });
  const darkAccentPalette = presentationHelper.resolveAccentPalette(readAntigravityConfiguredAccent({ isDark: true }), { isDark: true, fallback: '#2F71E3' });

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(resolvedTitle)} · ${escapeHtml(t('docTitleSuffix'))}</title>
  <style>
    :root {
      --accent: ${darkAccentPalette.normal};
      --accent-hover: ${darkAccentPalette.hover};
      --accent-pressed: ${darkAccentPalette.pressed};
      --on-accent: ${darkAccentPalette.onAccent};
      --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
      --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
      --ink: #e6edf3;
      --secondary: #a0a6ad;
      --muted: #828c96;
      --note: #bbc3ca;
      --track: #ffffff12;
      --line: #ffffff14;
      --input-border: #ffffff18;
      --input-bg: #ffffff03;
      --hover: #ffffff09;
      --selected: #ffffff10;
      --source-bg: #ffffff0a;
      --number-line: #ffffff25;
      --thumb: #ffffff;
      --danger: #ef7777;
      --error: #f7ad86;
      --panel-bg: #0e1318;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--ink);
      color-scheme: dark;
    }
    * {
      box-sizing: border-box;
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    *::-webkit-scrollbar {
      display: none;
      width: 0;
      height: 0;
    }
    button, input, textarea {
      font: inherit;
      color: inherit;
    }
    button {
      cursor: pointer;
    }
    [hidden] {
      display: none !important;
    }

    body {
      margin: 0;
      padding: 0;
      background: transparent;
      display: flex;
      justify-content: flex-start;
      color: var(--ink);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    .shell {
      position: relative;
      width: 340px;
      max-width: 100%;
      max-height: none;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--panel-bg);
      border: 1px solid #ffffff1c;
      border-radius: 20px;
      box-shadow: 0 16px 54px rgba(0, 0, 0, 0.35);
      padding: 16px 20px 14px;
    }
    .shell:hover {
      --panel-bg: #1f242a;
    }

    .title-heading {
      display: flex;
      flex: none;
      align-items: flex-start;
      gap: 10px;
      margin-right: 34px;
      border-radius: 5px;
      outline-offset: 4px;
      cursor: default;
      transition: max-height 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.18s ease, transform 0.22s ease, margin 0.22s ease;
      max-height: 60px;
      opacity: 1;
      transform: translateY(0);
      overflow: visible;
    }
    .shell.is-scrolled .title-heading {
      height: 0;
      min-height: 0;
      max-height: 0;
      opacity: 0;
      visibility: hidden;
      margin: 0;
      padding: 0;
      transform: translateY(-20px);
      overflow: hidden;
      pointer-events: none;
    }
    .open-pane {
      position: absolute;
      right: 13px;
      top: 14px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: none;
      color: var(--secondary);
      transition: color 150ms var(--ease-out), background-color 150ms var(--ease-out), opacity 160ms var(--ease-out), transform 160ms var(--ease-out);
      z-index: 5;
    }
    .open-pane:hover,
    .open-pane:focus-visible {
      color: var(--ink);
      background: var(--hover);
    }
    .open-pane:active:not(:disabled) {
      transform: scale(0.94);
    }
    .open-pane:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .open-pane:disabled {
      opacity: 0.55;
      cursor: wait;
    }
    .open-pane-tip {
      position: absolute;
      right: calc(100% + 6px);
      top: 50%;
      transform-origin: center right;
      transform: translateY(-50%) scale(0.96);
      padding: 4px 8px;
      border-radius: 6px;
      background: var(--panel-bg);
      color: var(--ink);
      border: 1px solid var(--line);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.2);
      font-size: 11px;
      line-height: 1.4;
      white-space: nowrap;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      transition: opacity 150ms var(--ease-out), transform 150ms var(--ease-out), visibility 0s linear 150ms;
      z-index: 20;
    }
    .open-pane:is(:hover, :focus-visible) .open-pane-tip {
      opacity: 1;
      transform: translateY(-50%) scale(1);
      visibility: visible;
      transition: opacity 150ms var(--ease-out) 160ms, transform 150ms var(--ease-out) 160ms, visibility 0s linear 160ms;
    }
    .shell.is-scrolled .open-pane {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transform: translateY(-20px);
    }
    h2.title {
      font-size: 24px;
      font-weight: 650;
      line-height: 1.3;
      letter-spacing: -0.5px;
      margin: 0;
      min-width: 0;
      overflow-wrap: anywhere;
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      overflow: hidden;
      color: var(--ink);
    }

    .title-progress {
      display: flex;
      flex: none;
      width: 32px;
      height: 32px;
      margin-top: 1px;
    }
    .title-progress svg {
      width: 32px;
      height: 32px;
      display: block;
    }
    .title-progress .progress-pie,
    .title-progress text {
      transition: opacity 160ms var(--ease-out), transform 160ms var(--ease-out);
      transform-origin: 12px 12px;
      pointer-events: none;
    }
    .title-progress text {
      opacity: 0;
      transform: scale(0.94);
    }
    .title-progress text.progress-unknown {
      opacity: 1;
      transform: none;
    }
    .title-heading:hover .progress-pie,
    .title-heading:focus-visible .progress-pie {
      opacity: 0;
      transform: scale(0.94);
    }
    .title-heading:hover text,
    .title-heading:focus-visible text {
      opacity: 1;
      transform: scale(1);
    }

    .panel-body {
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
      min-height: 0;
      margin-top: 14px;
      scrollbar-width: none;
      -ms-overflow-style: none;
      transition: margin-top 0.22s ease;
    }
    .shell.is-scrolled .panel-body {
      margin-top: 0;
    }
    .panel-body::-webkit-scrollbar {
      display: none;
      width: 0;
      height: 0;
    }

    .view {
      padding-bottom: 4px;
    }

    .status-line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .status-block {
      transform: translateY(2px);
      min-width: 0;
      flex: 1;
    }
    .status-name {
      display: flex;
      align-items: center;
      gap: 7px;
      line-height: 18px;
      font-size: 13px;
      min-width: 0;
    }
    .status-name > span:last-child {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .state-dot {
      width: 10px;
      height: 10px;
      border: 1.5px solid;
      border-radius: 50%;
      flex: none;
      background: transparent !important;
    }
    .timestamp {
      font-size: 11px;
      line-height: 16px;
      color: var(--secondary);
      margin-top: 2px;
      margin-left: 17px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .score {
      display: flex;
      align-items: baseline;
      line-height: 1;
      font-variant-numeric: tabular-nums;
      flex: none;
    }
    .score-number {
      font-size: 39px;
      font-weight: 550;
      letter-spacing: -1px;
      color: var(--ink);
    }
    .score-unit {
      font-size: 15px;
      color: var(--secondary);
      margin-left: 3px;
    }

    .meter {
      height: 4px;
      background: var(--track);
      border-radius: 999px;
      margin: 10px 0 8px;
      overflow: hidden;
    }
    .meter::after {
      content: "";
      display: block;
      height: 100%;
      width: ${progress != null ? Math.max(0, Math.min(100, progress)) : 0}%;
      background: ${stateColor};
      border-radius: inherit;
      transition: width 220ms var(--ease-out), background-color 180ms var(--ease-out);
    }

    .totals-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      color: var(--secondary);
    }
    .totals, .source-label {
      font-size: 11px;
      font-weight: 400;
      line-height: 16px;
    }
    .source-label {
      margin-left: auto;
      text-align: right;
      white-space: nowrap;
    }

    .summary-block {
      position: relative;
      margin: 10px 0;
      outline: none;
    }
    .overview-summary {
      font-size: 13px;
      line-height: 1.65;
      color: var(--note);
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .summary-expand {
      position: absolute;
      right: 0;
      bottom: 0;
      border: 0;
      background: linear-gradient(to right, transparent, var(--panel-bg) 18px);
      padding: 0 0 0 22px;
      color: var(--secondary);
      font-size: 12px;
      line-height: 21.45px;
      white-space: nowrap;
      cursor: pointer;
    }
    .summary-expand:hover {
      color: inherit;
    }
    .summary-block.expanded .overview-summary {
      display: block;
      -webkit-line-clamp: unset;
    }
    .summary-block.expanded .summary-expand {
      position: static;
      display: block;
      margin-left: auto;
      padding-left: 0;
      background: none;
    }

    .actions {
      display: flex;
      align-items: center;
      gap: 14px;
      margin: 12px 0 14px;
    }
    .primary {
      border: 0;
      background: var(--accent);
      color: var(--on-accent, #fff);
      border-radius: 9px;
      padding: 9px 14px;
      font-weight: 550;
      min-height: 36px;
      font-size: 13px;
      white-space: nowrap;
      flex-shrink: 0;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 1px 2px rgba(0, 0, 0, 0.14);
      transition: transform 160ms var(--ease-out), background-color 160ms var(--ease-out), opacity 160ms var(--ease-out);
    }
    .primary:hover:not(:disabled) {
      background: var(--accent-hover);
      color: var(--on-accent, #fff);
    }
    .primary:active:not(:disabled) {
      background: var(--accent-pressed, var(--accent-hover));
      transform: scale(0.97);
    }
    .text-button, .clear, .back {
      border: 0;
      background: none;
      padding: 0;
      color: var(--secondary);
      font-size: 12px;
      white-space: nowrap;
      cursor: pointer;
      transition: transform 160ms var(--ease-out), color 150ms var(--ease-out);
    }
    .text-button:hover, .back:hover {
      color: inherit;
    }
    .text-button:active:not(:disabled), .clear:active:not(:disabled), .back:active:not(:disabled) {
      transform: scale(0.97);
    }
    .actions .clear {
      margin-left: auto;
      font-size: 11px;
      color: var(--muted);
      white-space: nowrap;
      position: relative;
    }
    .actions .clear:hover {
      color: var(--danger);
    }
    .clear-tooltip {
      position: absolute;
      right: 0;
      bottom: calc(100% + 8px);
      padding: 6px 9px;
      border-radius: 6px;
      background: var(--panel-bg);
      color: var(--secondary);
      border: 1px solid var(--line);
      font-size: 11px;
      pointer-events: none;
      transform-origin: bottom right;
      opacity: 0;
      transform: scale(0.96) translateY(3px);
      visibility: hidden;
      transition: opacity 150ms var(--ease-out), transform 150ms var(--ease-out), visibility 0s linear 150ms;
      white-space: nowrap;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.24);
      z-index: 10;
    }
    .clear:is(:hover, :focus-visible) .clear-tooltip {
      opacity: 1;
      transform: scale(1) translateY(0);
      visibility: visible;
      transition: opacity 150ms var(--ease-out) 160ms, transform 150ms var(--ease-out) 160ms, visibility 0s linear 160ms;
    }

    .section-head {
      border-top: 1px solid var(--line);
      padding-top: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 4px;
    }
    .section-head h3 {
      font-size: 12px;
      font-weight: 550;
      margin: 0;
      color: var(--ink);
    }
    .remaining-toggle {
      border: 0;
      background: none;
      padding: 0;
    }
    .row-detail {
      font-size: 12px;
      font-weight: 400;
      line-height: 18px;
      color: var(--secondary);
      white-space: nowrap;
    }

    .task-row {
      position: relative;
      display: flex;
      gap: 9px;
      align-items: flex-start;
      padding: 9px 0;
      overflow: hidden;
      isolation: isolate;
    }
    .task-row:focus-visible {
      outline: 1px solid var(--accent);
      outline-offset: -1px;
    }
    .task-dot {
      width: 12px;
      height: 12px;
      border: 1.3px solid #c89b38;
      border-radius: 50%;
      margin-top: 4px;
      flex: none;
    }
    .task-row[data-status="done"] .task-dot {
      border-color: #548eea;
      background: rgba(84, 142, 234, 0.22);
    }
    .task-content {
      min-width: 0;
      flex: 1;
    }
    .task-title {
      font-size: 13px;
      line-height: 1.4;
      color: var(--ink);
      word-break: break-word;
    }
    .task-meta {
      font-size: 10px;
      color: var(--secondary);
      margin-top: 3px;
    }
    .task-source {
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      padding-left: 28px;
      background: linear-gradient(to right, transparent, var(--panel-bg) 25px);
      opacity: 0;
      pointer-events: none;
      transform: translateX(4px);
      transition: opacity 0.13s ease, transform 0.13s ease;
    }
    .task-source button {
      border: 0;
      border-radius: 6px;
      background: var(--source-bg);
      color: var(--ink);
      padding: 5px 7px;
      font-size: 11px;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .task-source button:hover {
      background: var(--hover);
    }
    .task-row:hover .task-source,
    .task-row:focus-within .task-source {
      opacity: 1;
      pointer-events: auto;
      transform: none;
    }
    @media (hover: none) {
      .task-source {
        opacity: 1;
        pointer-events: auto;
        transform: none;
      }
    }

    .empty {
      font-size: 12px;
      color: var(--secondary);
      padding: 8px 0;
      text-align: left;
    }

    .quiet-row {
      border: 0;
      border-top: 1px solid var(--line);
      display: flex;
      justify-content: space-between;
      align-items: center;
      width: 100%;
      background: none;
      color: inherit;
      padding: 10px 0;
      text-align: left;
      font-size: 12px;
      cursor: pointer;
      transition: transform 160ms var(--ease-out), color 150ms var(--ease-out);
    }
    .quiet-row:active:not(:disabled) {
      transform: scale(0.988);
    }
    .quiet-row span:last-child {
      color: var(--secondary);
      transition: transform 160ms var(--ease-out), color 150ms var(--ease-out);
    }
    .quiet-row:hover span:last-child {
      transform: translateX(2px);
    }
    .quiet-row:hover {
      color: var(--ink);
    }

    .overview-bottom {
      margin-top: 8px;
    }

    .app-update {
      margin-top: 3px;
      padding: 10px 11px;
      background: var(--hover);
      border: 1px solid var(--line);
      border-radius: 10px;
    }
    .app-update-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .app-update-label {
      font-size: 12px;
      line-height: 18px;
      color: var(--ink);
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .app-update-button {
      flex: none;
      padding: 5px 10px;
      min-height: 28px;
      border-radius: 7px;
      font-size: 11px;
    }
    .app-update-detail {
      margin-top: 7px;
      font-size: 11px;
      line-height: 1.6;
      color: var(--secondary);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      user-select: text;
    }
    .app-update[data-failed=true] .app-update-detail {
      color: var(--error);
    }

    .version-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 0 2px;
      font-size: 11px;
      line-height: 16px;
      color: var(--muted);
    }
    .version-bar-text {
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .version-bar[data-failed=true] .version-bar-text {
      color: var(--error);
    }
    .version-check-button {
      flex: none;
      font-size: 11px;
      color: var(--muted);
    }
    .version-check-button:hover:not(:disabled) {
      color: inherit;
    }

    /* Views */
    .view-heading {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--panel-bg);
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 4px 0 10px;
      margin-bottom: 6px;
    }
    .view-heading h3 {
      font-size: 14px;
      font-weight: 600;
      margin: 0;
      color: var(--ink);
    }
    .view-heading .back {
      font-size: 13px;
      font-weight: 500;
      color: var(--secondary);
      padding: 4px 8px;
      margin-right: -6px;
      border-radius: 6px;
      cursor: pointer;
      transition: color 0.12s, background 0.12s;
    }
    .view-heading .back:hover {
      color: var(--ink);
      background: var(--hover);
    }
    .view-heading::after {
      content: "";
      position: absolute;
      left: -20px;
      right: -20px;
      top: 100%;
      height: 20px;
      background: linear-gradient(to bottom, var(--panel-bg), transparent);
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.2s ease-out, background 0.15s ease-out;
    }
    .shell.is-scrolled .view-heading::after {
      opacity: 1;
    }

    /* Edit View */
    .choices-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-bottom: 12px;
    }
    .choice {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 8px 9px;
      border: 0;
      border-radius: 7px;
      background: none;
      color: inherit;
      text-align: left;
      font-size: 13px;
      cursor: pointer;
      transition: transform 160ms var(--ease-out), background-color 150ms var(--ease-out);
    }
    .choice:hover {
      background: var(--hover);
    }
    .choice:active:not(:disabled) {
      transform: scale(0.988);
    }
    .choice[aria-pressed="true"] {
      background: var(--selected);
    }
    .dot {
      width: 12px;
      height: 12px;
      border: 1.6px solid var(--mark);
      border-radius: 50%;
      flex: none;
      transition: background-color 180ms var(--ease-out), border-color 180ms var(--ease-out);
    }
    .choice[aria-pressed="true"] .dot {
      background: var(--mark);
      box-shadow: inset 0 0 0 2px var(--panel-bg);
    }

    .progress-section {
      margin-top: 20px;
    }
    .progress-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .label {
      font-size: 11px;
      color: var(--secondary);
    }
    .number-wrap {
      display: flex;
      align-items: center;
      gap: 5px;
      color: var(--secondary);
    }
    .progress-number {
      appearance: textfield;
      color: var(--ink);
      width: 65px;
      padding: 2px 3px 4px;
      background: none;
      border: 0;
      border-bottom: 1px solid var(--number-line);
      font-size: 27px;
      font-weight: 550;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .progress-number::-webkit-inner-spin-button {
      appearance: none;
    }
    .range {
      position: relative;
      height: 48px;
      margin-top: 2px;
      --mark: ${stateColor};
    }
    .range-track {
      position: absolute;
      left: 7px;
      right: 7px;
      top: 9px;
      height: 6px;
      border-radius: 999px;
      background: linear-gradient(to right, var(--range-fill, var(--mark)) var(--fill), var(--track) var(--fill));
      pointer-events: none;
      transition: background-color 160ms var(--ease-out);
    }
    .range.is-dragging .range-track {
      transition: none;
    }
    .range-input {
      position: relative;
      appearance: none;
      width: 100%;
      height: 24px;
      background: transparent;
      margin: 0;
      display: block;
      padding: 0;
      cursor: pointer;
    }
    .range-input::-webkit-slider-runnable-track {
      height: 6px;
      background: transparent;
    }
    .range-input::-webkit-slider-thumb {
      appearance: none;
      width: 16px;
      height: 16px;
      margin-top: -5px;
      background: var(--thumb);
      border: 0.5px solid rgba(0, 0, 0, 0.14);
      border-radius: 50%;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28), 0 0 0 0.5px rgba(0, 0, 0, 0.08);
      transition: transform 150ms var(--ease-out), box-shadow 150ms var(--ease-out);
    }
    .range-input:hover::-webkit-slider-thumb {
      transform: scale(1.06);
    }
    .range-input:active::-webkit-slider-thumb {
      transform: scale(1.1);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.34), 0 0 0 1px rgba(0, 0, 0, 0.12);
    }
    .range-nodes {
      position: absolute;
      left: 7px;
      right: 7px;
      top: 0;
      pointer-events: none;
    }
    .range-node {
      position: absolute;
      left: var(--at);
      top: 8px;
      width: 0;
      font-size: 10px;
      font-weight: 500;
      opacity: 0.78;
      color: var(--secondary);
      font-variant-numeric: tabular-nums;
    }
    .range-node::before {
      display: none;
    }
    .range-node-label {
      position: absolute;
      top: 20px;
      left: 0;
      transform: translateX(-50%);
    }
    .range-node:first-child .range-node-label {
      transform: none;
    }
    .range-node:last-child .range-node-label {
      transform: translateX(-100%);
    }
    .unknown-row {
      display: flex;
      justify-content: flex-end;
      margin: 2px 0 18px;
    }
    .unknown {
      font-size: 11px;
      color: var(--secondary);
      border: 0;
      background: none;
      padding: 0;
      cursor: pointer;
    }
    .unknown:hover {
      color: var(--ink);
    }

    .note-label {
      display: block;
      font-size: 11px;
      color: var(--secondary);
      margin-bottom: 8px;
    }
    textarea.note-input {
      display: block;
      width: 100%;
      resize: vertical;
      min-height: 66px;
      max-height: 140px;
      background: var(--input-bg);
      color: inherit;
      border: 1px solid var(--input-border);
      border-radius: 8px;
      padding: 9px;
      line-height: 1.6;
      font-size: 12px;
    }
    textarea.note-input:focus-visible {
      outline: none;
    }

    .edit-actions {
      display: flex;
      justify-content: flex-end;
      gap: 18px;
      align-items: center;
      padding: 21px 0 16px;
    }

    .feedback-msg {
      font-size: 11px;
      color: var(--secondary);
      margin-top: 10px;
      text-align: right;
    }
    .feedback-msg.error {
      color: var(--error);
    }
    .feedback-msg.success {
      color: #548eea;
    }

    :root[data-color-mode="light"],
    :root.light {
      --accent: ${lightAccentPalette.normal};
      --accent-hover: ${lightAccentPalette.hover};
      --accent-pressed: ${lightAccentPalette.pressed};
      --on-accent: ${lightAccentPalette.onAccent};
      --ink: #22272e;
      --secondary: #576374;
      --muted: #667383;
      --note: #46515f;
      --track: #dfe4ea;
      --line: #dfe4ea;
      --input-border: #c7d0da;
      --input-bg: #f7f9fb;
      --hover: #f0f3f6;
      --selected: #e9edf2;
      --source-bg: #e9eef4;
      --number-line: #b6c1ce;
      --thumb: #ffffff;
      --danger: #bf2f3a;
      --error: #b13a2d;
      --panel-bg: #fff;
      color: var(--ink);
      color-scheme: light;
    }
    html[data-color-mode="light"] .shell,
    html.light .shell {
      --panel-bg: #fff;
      border-color: #dfe4ea;
      box-shadow: none;
    }
    html[data-color-mode="light"] .shell:hover,
    html.light .shell:hover {
      --panel-bg: #f5f6f7;
    }
    html[data-color-mode="light"] .range,
    html.light .range {
      --range-fill: color-mix(in srgb, var(--mark) 85%, #000);
    }

    @media (prefers-color-scheme: light) {
      :root:not([data-color-mode="dark"]):not(.dark) {
        --accent: ${lightAccentPalette.normal};
        --accent-hover: ${lightAccentPalette.hover};
        --accent-pressed: ${lightAccentPalette.pressed};
        --on-accent: ${lightAccentPalette.onAccent};
        --ink: #22272e;
        --secondary: #576374;
        --muted: #667383;
        --note: #46515f;
        --track: #dfe4ea;
        --line: #dfe4ea;
        --input-border: #c7d0da;
        --input-bg: #f7f9fb;
        --hover: #f0f3f6;
        --selected: #e9edf2;
        --source-bg: #e9eef4;
        --number-line: #b6c1ce;
        --thumb: #ffffff;
        --danger: #bf2f3a;
        --error: #b13a2d;
        --panel-bg: #fff;
        color: var(--ink);
        color-scheme: light;
      }
      html:not([data-color-mode="dark"]):not(.dark) .shell {
        --panel-bg: #fff;
        border-color: #dfe4ea;
        box-shadow: none;
      }
      html:not([data-color-mode="dark"]):not(.dark) .shell:hover {
        --panel-bg: #f5f6f7;
      }
      html:not([data-color-mode="dark"]):not(.dark) .range {
        --range-fill: color-mix(in srgb, var(--mark) 85%, #000);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .primary:active:not(:disabled),
      .text-button:active:not(:disabled),
      .clear:active:not(:disabled),
      .back:active:not(:disabled),
      .choice:active:not(:disabled),
      .quiet-row:active:not(:disabled),
      .open-pane:active:not(:disabled),
      .range-input:hover::-webkit-slider-thumb,
      .range-input:active::-webkit-slider-thumb {
        transform: none;
      }
    }
  </style>
</head>
<body>
  <div class="shell" id="agentThingsCard">
    <button type="button" class="open-pane" id="btnOpenPane" aria-label="${escapeHtml(t('openInSidebar'))}" onclick="onOpenPaneClick()">
      <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <rect x="6.65" y="8.15" width="14.7" height="11.7" rx="3" stroke="currentColor" stroke-width="1.3"></rect>
        <path d="M16.3 8.2V19.8" stroke="currentColor" stroke-width="1.3"></path>
      </svg>
      <span class="open-pane-tip" role="tooltip">${escapeHtml(t('openInSidebar'))}</span>
    </button>
    <div class="title-heading" tabindex="0">
      <span class="title-progress" id="titleProgress">
        ${renderSvgRing(progress, state)}
      </span>
      <h2 class="title" id="cardTitle" title="${escapeHtml(resolvedTitle)}">${escapeHtml(resolvedTitle)}</h2>
    </div>

    <div class="panel-body" id="panelBody">
      <!-- Overview View -->
      <div id="overviewView" class="view overview">
        <div class="status-line">
          <div class="status-block">
            <div class="status-name">
              <span class="state-dot" id="overviewDot" style="border-color:${stateColor};"></span>
              <span id="overviewStatusLabel">${escapeHtml(stateLabel)}</span>
            </div>
            <div class="timestamp" id="overviewTimestamp">${escapeHtml(timestampStr)}</div>
          </div>
          <div class="score">
            <span class="score-number" id="overviewScoreNumber">${progress != null ? progress : '—'}</span>
            <span class="score-unit" ${progress == null ? 'hidden' : ''}>%</span>
          </div>
        </div>

        <div class="meter" id="overviewMeter" style="--fill:${progress != null ? Math.max(0, Math.min(100, progress)) : 0}%; --mark:${stateColor};"></div>

        <div class="totals-row">
          <span class="totals" id="overviewTotals">${escapeHtml(totalsText)}</span>
          <span class="source-label" id="overviewSourceLabel">${escapeHtml(sourceLabel)}</span>
        </div>

        <div class="summary-block" id="summaryBlock" tabindex="0"${summaryText ? '' : ' hidden'}>
          <div class="overview-summary" id="overviewSummary">${escapeHtml(summaryText)}</div>
          <button class="summary-expand" id="summaryExpand" onclick="toggleSummaryExpand()" hidden>${escapeHtml(t('expandAll'))}</button>
        </div>

        <div class="actions">
          <button class="primary" id="btnAnalyze" onclick="onAnalyzeClick()">${escapeHtml(t('btnUpdate'))}</button>
          <button class="text-button" onclick="switchToEdit()">${escapeHtml(t('btnAdjust'))}</button>
          <button class="clear" aria-label="${escapeHtml(t('btnClear'))}" onclick="onClearClick()">
            <span class="clear-tooltip" role="tooltip">${escapeHtml(t('clearTooltip'))}</span>
            ${escapeHtml(t('btnClear'))}
          </button>
        </div>

        <!-- Section Head -->
        <div class="section-head">
          <h3 id="remainingTasksHeading">${escapeHtml(t('remainingHeadingPattern', { count: uncompletedTasks.length }))}</h3>
          ${uncompletedTasks.length > 3 ? `
            <button class="text-button row-detail" id="btnToggleAllRemaining" onclick="toggleAllRemaining()">${escapeHtml(t('showAllCountPattern', { count: uncompletedTasks.length }))}</button>
          ` : ''}
        </div>

        <!-- Tasks list -->
        <div class="tasks-list" id="uncompletedTasksList">
          ${allTasks.length === 0 ? `<div class="empty">${escapeHtml(t('emptyNoTasks'))}</div>`
            : uncompletedTasks.length === 0 ? `<div class="empty">${escapeHtml(t('emptyNoRemaining'))}</div>` : ''}
          ${uncompletedTasks.map((task, idx) => {
            const hasSource = Boolean(task.source?.locator || task.source?.turnId);
            const taskTitle = task.title || task.summary || t('untitledTask');
            return `
            <div class="task-row ${idx >= 3 ? 'remaining-hidden' : ''}" data-status="${escapeHtml(task.status)}" tabindex="0" ${idx >= 3 ? 'hidden' : ''}>
              <span class="task-dot"></span>
              <div class="task-content">
                <div class="task-title">${escapeHtml(taskTitle)}</div>
                <div class="task-meta">${escapeHtml(uiTaskLabels[task.status] || task.status)}</div>
              </div>
              ${hasSource ? `
                <div class="task-source">
                  <button type="button" aria-label="${escapeHtml(t('viewSourceAriaPrefix') + taskTitle)}" data-source="${escapeHtml(JSON.stringify(task.source))}" onclick="onSourceClick(this)">${escapeHtml(t('viewSource'))}</button>
                </div>
              ` : ''}
            </div>
          `;
          }).join('')}
        </div>

        <!-- Bottom Rows (1:1 identical to sidebar) -->
        <div class="overview-bottom">
          <button class="quiet-row history-open" onclick="switchToHistory()">
            <span>${escapeHtml(t('completedHeading'))}</span>
            <span class="row-detail" id="historyCount">${escapeHtml(t('countArrowPattern', { count: completedTasks.length }))}</span>
          </button>
          <button class="quiet-row note-open" onclick="switchToEditNote()">
            <span>${escapeHtml(t('notesLabel'))}</span>
            <span class="row-detail" id="noteOpenLabel">${escapeHtml(note ? t('editLabel') : t('addLabel'))}</span>
          </button>
          <div class="app-update" id="appUpdateBox" hidden>
            <div class="app-update-row">
              <span class="app-update-label" id="appUpdateLabel" role="status"></span>
              <button type="button" class="primary app-update-button" id="btnAppUpdate" onclick="onUpgradeClick()">${escapeHtml(t('upgradeBtn'))}</button>
            </div>
            <div class="app-update-detail" id="appUpdateDetail" hidden></div>
          </div>
        </div>
        <div class="version-bar" id="versionBar">
          <span class="version-bar-text" id="versionBarText" role="status">${escapeHtml(t('versionTagPattern', { version: PACKAGE_VERSION }))}</span>
          <button type="button" class="text-button version-check-button" id="btnCheckUpdate" onclick="onCheckUpdateClick()">${escapeHtml(t('checkUpdateBtn'))}</button>
        </div>
      </div>

      <!-- History View -->
      <div id="historyView" class="view history-view" hidden>
        <div class="view-heading">
          <h3>${escapeHtml(t('completedHeading'))}</h3>
          <button class="back" onclick="switchToOverview()">${escapeHtml(t('backLabel'))}</button>
        </div>
        <div class="history-list" id="historyList">
          ${completedTasks.length === 0 ? `<div class="empty">${escapeHtml(t('emptyCompleted'))}</div>` : ''}
          ${completedTasks.map((task) => {
            const hasSource = Boolean(task.source?.locator || task.source?.turnId);
            const taskTitle = task.title || task.summary || t('completedTaskFallback');
            return `
            <div class="task-row" data-status="done" tabindex="0">
              <span class="task-dot"></span>
              <div class="task-content">
                <div class="task-title">${escapeHtml(taskTitle)}</div>
                <div class="task-meta">${escapeHtml(uiTaskLabels.done)}</div>
              </div>
              ${hasSource ? `
                <div class="task-source">
                  <button type="button" aria-label="${escapeHtml(t('viewSourceAriaPrefix') + taskTitle)}" data-source="${escapeHtml(JSON.stringify(task.source))}" onclick="onSourceClick(this)">${escapeHtml(t('viewSource'))}</button>
                </div>
              ` : ''}
            </div>
          `;
          }).join('')}
        </div>
      </div>

      <!-- Edit View -->
      <div id="editView" class="view edit-view" hidden>
        <div class="view-heading">
          <h3>${escapeHtml(t('editHeading'))}</h3>
          <button class="back" onclick="switchToOverview()">${escapeHtml(t('backLabel'))}</button>
        </div>
        <div class="choices-list">
          ${Object.entries(uiLabels).map(([key, label]) => `
            <button class="choice" id="choice-${key}" ${key === 'pushed' ? 'hidden' : ''} aria-pressed="${state === key ? 'true' : 'false'}" style="--mark:${colors[key]}" onclick="selectState('${key}')">
              <span class="dot"></span>
              <span>${escapeHtml(label)}</span>
            </button>
          `).join('')}
        </div>

        <div class="progress-section">
          <div class="progress-head">
            <label class="label" for="inputProgressNumber">${escapeHtml(t('progressLabel'))}</label>
            <div class="number-wrap">
              <input type="number" id="inputProgressNumber" class="progress-number" min="0" max="100" step="1" value="${progress != null ? progress : ''}" placeholder="—" aria-label="${escapeHtml(t('progressLabel'))}" oninput="onNumberInput(this.value)" onkeydown="onProgressKeyDown(event)">
              <span>%</span>
            </div>
          </div>

          <div class="range" id="rangeBox" style="--mark:${stateColor}; --fill:${progress != null ? Math.max(0, Math.min(100, progress)) : 0}%;">
            <div class="range-track"></div>
            <div class="range-nodes" aria-hidden="true">
              ${[0, 25, 50, 75, 100].map(val => `
                <span class="range-node" style="--at:${val}%;">
                  <span class="range-node-label">${val}</span>
                </span>
              `).join('')}
            </div>
            <input type="range" id="inputSlider" class="range-input" min="0" max="100" step="1" value="${progress != null ? progress : 0}" aria-label="${escapeHtml(t('sliderAriaLabel'))}" onpointerdown="onSliderPointerDown()" onpointerup="onSliderPointerUp()" onpointercancel="onSliderPointerUp()" oninput="onSliderInput(this.value)">
          </div>

          <div class="unknown-row">
            <button type="button" class="unknown" onclick="onClearProgressClick()">${escapeHtml(t('clearValueBtn'))}</button>
          </div>
        </div>

        <label class="note-label" for="txtNote">${escapeHtml(t('notesLabel'))}</label>
        <textarea id="txtNote" class="note-input" maxlength="4000" placeholder="${escapeHtml(t('notePlaceholder'))}" aria-label="${escapeHtml(t('noteAriaLabel'))}" oninput="markFormDirty()">${escapeHtml(note)}</textarea>

        <div id="conflictBox" class="conflict-box" style="display:none; margin: 10px 0; padding: 8px 12px; background: rgba(230, 80, 80, 0.12); border: 1px solid rgba(230, 80, 80, 0.35); border-radius: 6px; font-size: 12px; line-height: 1.5; color: var(--ink);">
          <div id="conflictMsg">${escapeHtml(t('conflictBanner'))}</div>
          <div style="margin-top: 6px;">
            <button type="button" class="text-button" id="btnResolveConflict" style="color: var(--mark); text-decoration: underline; padding: 0;" onclick="resolveConflictKeepDraft()">${escapeHtml(t('resolveConflictBtn'))}</button>
          </div>
        </div>

        <div class="edit-actions">
          <button class="text-button" onclick="switchToOverview()">${escapeHtml(t('cancelBtn'))}</button>
          <button class="primary" id="btnSaveRecord" onclick="onSaveRecord()">${escapeHtml(t('saveBtn'))}</button>
        </div>
      </div>
    </div>

    <div class="feedback-msg" id="feedbackMsg" role="status"></div>
  </div>

  <script>
    const colors = ${JSON.stringify(colors)};
    const i18n = ${JSON.stringify(clientI18n)};
    const labels = i18n.labels || {};
    const taskLabels = i18n.taskLabels || {};
    const fmt = (key, vars = {}) => String(i18n[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c]));
    }
    const conversationId = ${JSON.stringify(conversationId)};
    const connection = ${configJson};
    const computeUpdateBannerState = ${updateBannerState.toString()};
    let currentRevision = ${Number(revision) || 0};
    let savedRevision = ${Number(revision) || 0};
    let draftBaseRevision = savedRevision;
    let isFormDirty = false;
    let pendingRemoteSnapshot = null;
    let saveSwitchTimer = null;
    let currentUpdateInfo = null;
    let updateTimer = null;
    let manualCheckTimer = null;
    let updateChecking = false;
    let upgradeStarting = false;
    let updateConnectionError = '';
    let manualCheckStatus = '';
    let manualCheckError = '';
    let updatePollingStarted = false;
    let isSessionAnalyzing = false;
    let currentState = ${JSON.stringify(state)};
    let currentProgress = ${progress != null ? Number(progress) : 'null'};
    let isDraggingSlider = false;
    let hostChannelPort = null;
    let hostHandshakePending = false;
    let hostHandshakePromise = null;

    function resetScroll() {
      const panel = document.getElementById('panelBody');
      const shell = document.getElementById('agentThingsCard');
      if (panel) panel.scrollTop = 0;
      if (shell) shell.classList.remove('is-scrolled');
    }

    function showConflictNotice(msg) {
      const box = document.getElementById('conflictBox');
      const text = document.getElementById('conflictMsg');
      if (box && text) {
        text.textContent = msg || i18n.conflictBanner;
        box.style.display = 'block';
      }
      showFeedback(i18n.conflictDetectedFeedback, true);
    }

    function hideConflictNotice() {
      const box = document.getElementById('conflictBox');
      if (box) box.style.display = 'none';
    }

    function resolveConflictKeepDraft() {
      draftBaseRevision = savedRevision;
      hideConflictNotice();
      showFeedback(i18n.conflictRebasedFeedback);
    }

    function switchToEdit() {
      if (saveSwitchTimer) {
        clearTimeout(saveSwitchTimer);
        saveSwitchTimer = null;
      }
      resetScroll();
      draftBaseRevision = savedRevision;
      isFormDirty = false;
      hideConflictNotice();
      document.getElementById('overviewView').hidden = true;
      document.getElementById('historyView').hidden = true;
      document.getElementById('editView').hidden = false;
      clearFeedback();
    }

    function switchToEditNote() {
      switchToEdit();
      setTimeout(function() {
        const txt = document.getElementById('txtNote');
        if (txt) txt.focus();
      }, 50);
    }

    function switchToHistory() {
      resetScroll();
      document.getElementById('overviewView').hidden = true;
      document.getElementById('editView').hidden = true;
      document.getElementById('historyView').hidden = false;
      clearFeedback();
    }

    function switchToOverview() {
      if (saveSwitchTimer) {
        clearTimeout(saveSwitchTimer);
        saveSwitchTimer = null;
      }
      resetScroll();
      document.getElementById('editView').hidden = true;
      document.getElementById('historyView').hidden = true;
      document.getElementById('overviewView').hidden = false;
      isFormDirty = false;
      hideConflictNotice();
      clearFeedback();
      if (pendingRemoteSnapshot) {
        const pending = pendingRemoteSnapshot;
        pendingRemoteSnapshot = null;
        applyFullProgressToUI(pending);
      } else {
        checkSummaryOverflow();
      }
    }

    function markFormDirty() {
      isFormDirty = true;
    }

    function selectState(stateKey, isRemoteSync = false) {
      if (!isRemoteSync) markFormDirty();
      currentState = stateKey;
      for (const key of Object.keys(labels)) {
        const btn = document.getElementById('choice-' + key);
        if (btn) btn.setAttribute('aria-pressed', String(key === stateKey));
      }
      if (!isRemoteSync) {
        if (stateKey === 'unstarted') {
          updateProgressVal(0);
        } else if (stateKey === 'completed' || stateKey === 'pushed') {
          updateProgressVal(100);
        }
      }
      updateRangeMark(colors[stateKey] || colors.unfinished);
    }

    function onNumberInput(val) {
      markFormDirty();
      const num = val === '' ? null : Number(val);
      if (num !== null && !isNaN(num)) {
        const clamped = Math.max(0, Math.min(100, Math.round(num)));
        updateProgressVal(clamped);
        const nextState = clamped === 100 ? (currentState === 'pushed' ? 'pushed' : 'completed')
          : (clamped === 0 && currentState === 'unstarted' ? 'unstarted' : 'unfinished');
        selectState(nextState);
      } else {
        updateProgressVal(null);
      }
    }

    function onProgressKeyDown(event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        onSaveRecord();
      }
    }

    function onSliderPointerDown() {
      isDraggingSlider = true;
      const rangeBox = document.getElementById('rangeBox');
      if (rangeBox) rangeBox.classList.add('is-dragging');
    }

    function onSliderPointerUp() {
      isDraggingSlider = false;
      const rangeBox = document.getElementById('rangeBox');
      if (rangeBox) rangeBox.classList.remove('is-dragging');
    }

    function onSliderInput(val) {
      markFormDirty();
      const value = Number(val);
      const nearest = Math.round(value / 25) * 25;
      const snapped = (isDraggingSlider && Math.abs(value - nearest) <= 2) ? nearest : value;
      updateProgressVal(snapped);
      const nextState = snapped === 100 ? (currentState === 'pushed' ? 'pushed' : 'completed')
        : (snapped === 0 && currentState === 'unstarted' ? 'unstarted' : 'unfinished');
      selectState(nextState);
    }

    function onClearProgressClick() {
      updateProgressVal(null);
    }

    function updateProgressVal(val) {
      currentProgress = val;
      const slider = document.getElementById('inputSlider');
      const numberInput = document.getElementById('inputProgressNumber');
      const rangeBox = document.getElementById('rangeBox');
      if (slider) slider.value = val !== null ? val : 0;
      if (numberInput) numberInput.value = val !== null ? val : '';
      if (rangeBox) rangeBox.style.setProperty('--fill', (val !== null ? val : 0) + '%');
    }

    function updateRangeMark(markColor) {
      const rangeBox = document.getElementById('rangeBox');
      if (rangeBox) rangeBox.style.setProperty('--mark', markColor);
    }

    function toggleAllRemaining() {
      const hiddenRows = document.querySelectorAll('.remaining-hidden');
      const btn = document.getElementById('btnToggleAllRemaining');
      const isExpanded = btn?.getAttribute('data-expanded') === 'true';
      hiddenRows.forEach(function(row) { row.hidden = isExpanded; });
      if (btn) {
        btn.setAttribute('data-expanded', String(!isExpanded));
        const total = hiddenRows.length + 3;
        btn.textContent = isExpanded ? fmt('showAllCountPattern', { count: total }) : i18n.collapseArrow;
      }
    }

    function toggleSummaryExpand() {
      const block = document.getElementById('summaryBlock');
      const btn = document.getElementById('summaryExpand');
      if (!block || !btn) return;
      const isExpanded = block.classList.toggle('expanded');
      btn.textContent = isExpanded ? i18n.collapse : i18n.expandAll;
    }

    function checkSummaryOverflow() {
      const summaryEl = document.getElementById('overviewSummary');
      const btn = document.getElementById('summaryExpand');
      if (summaryEl && btn) {
        btn.hidden = summaryEl.scrollHeight <= summaryEl.clientHeight + 2;
      }
    }

    function postWindowLocateRequest(source, { timeoutMs = 15000 } = {}) {
      return new Promise((resolve, reject) => {
        if (!window.parent || window.parent === window) {
          reject(new Error(i18n.locateUnsupported));
          return;
        }
        const nonce = 'loc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        const timer = setTimeout(() => {
          pendingActions.delete(nonce);
          reject(new Error(i18n.locateTimeout));
        }, timeoutMs);
        pendingActions.set(nonce, { resolve, reject, timer });
        try {
          window.parent.postMessage({
            type: 'AGENT_THINGS_LOCATE',
            conversationId,
            nonce,
            source,
          }, '*');
        } catch (err) {
          clearTimeout(timer);
          pendingActions.delete(nonce);
          reject(err);
        }
      });
    }

    async function onSourceClick(button) {
      if (button) button.disabled = true;
      try {
        const sourceJson = button.getAttribute('data-source');
        if (!sourceJson) return;
        const source = JSON.parse(sourceJson);
        showFeedback(i18n.locatingSourceMessage);

        const result = (hostChannelPort && !hostHandshakePending)
          ? await postHostChannelRequest({
              type: 'AGENT_THINGS_LOCATE',
              source,
            }, { timeoutMs: 18000, errorLabel: i18n.locateTimeout })
          : await postWindowLocateRequest(source);

        showFeedback(result?.message || i18n.locatedJumpMessage);
      } catch (err) {
        showFeedback(i18n.locateCommandErrorPrefix + (err.message || i18n.unknownActionError), true);
      } finally {
        if (button) button.disabled = false;
      }
    }

    function describeAnalysisError(error) {
      if (error == null) return '';
      if (typeof error === 'string') return error;
      if (typeof error === 'object') return String(error.message || error.code || '');
      return String(error);
    }

    function showFeedback(msg, isError = false) {
      const el = document.getElementById('feedbackMsg');
      if (!el) return;
      el.textContent = msg;
      el.className = 'feedback-msg ' + (isError ? 'error' : 'success');
      setTimeout(function() { if (el.textContent === msg) el.textContent = ''; }, 4000);
    }

    function clearFeedback() {
      const el = document.getElementById('feedbackMsg');
      if (el) el.textContent = '';
    }

    let sseSource = null;
    let sseReconnectTimer = null;
    let authTicket = null;
    let serviceOrigin = connection?.origin || null;
    const pendingActions = new Map();

    function postHostChannelRequest(message, { timeoutMs = 12000, errorLabel = i18n.cardTimeout } = {}) {
      return new Promise((resolve, reject) => {
        if (!hostChannelPort) {
          reject(new Error(i18n.locateHostDisconnected));
          return;
        }
        const nonce = 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        const timer = setTimeout(() => {
          pendingActions.delete(nonce);
          reject(new Error(errorLabel));
        }, timeoutMs);

        pendingActions.set(nonce, { resolve, reject, timer });

        try {
          hostChannelPort.postMessage(Object.assign({}, message, {
            conversationId: conversationId,
            nonce: nonce,
          }));
        } catch (err) {
          clearTimeout(timer);
          pendingActions.delete(nonce);
          reject(err);
        }
      });
    }

    async function sendProxyAction(action, payload = {}) {
      if (hostHandshakePromise) {
        try { await hostHandshakePromise; } catch (_) {}
      } else if (!hostChannelPort) {
        try { await requestHostAuth(); } catch (_) {}
      }
      return postHostChannelRequest({
        type: 'AGENT_THINGS_ACTION_PROXY',
        action: action,
        payload: payload,
      });
    }

    function sendOpenPaneViaEmbedNative() {
      if (window.parent && window.parent !== window) {
        try {
          window.parent.postMessage({
            type: 'OPEN_SIDECAR',
            target: 'things/things_board',
          }, '*');
          return true;
        } catch (_) {}
      }
      return false;
    }

    async function onOpenPaneClick() {
      const btn = document.getElementById('btnOpenPane');
      if (btn && btn.disabled) return;
      try {
        if (btn) btn.disabled = true;
        clearFeedback();
        if (hostHandshakePending && hostHandshakePromise) {
          await Promise.race([
            hostHandshakePromise.catch(() => null),
            new Promise((resolve) => setTimeout(resolve, 250)),
          ]);
        }
        if (hostChannelPort && !hostHandshakePending) {
          try {
            await postHostChannelRequest({
              type: 'AGENT_THINGS_OPEN_PANE',
            }, { timeoutMs: 4500, errorLabel: i18n.cardRequestTimeout });
            return;
          } catch (err) {
            if (err && err.isHostBusinessError) {
              throw err;
            }
            if (sendOpenPaneViaEmbedNative()) {
              return;
            }
            throw err;
          }
        }
        if (sendOpenPaneViaEmbedNative()) {
          return;
        }
        try { await requestHostAuth(); } catch (_) {}
        if (hostChannelPort && !hostHandshakePending) {
          await postHostChannelRequest({
            type: 'AGENT_THINGS_OPEN_PANE',
          }, { timeoutMs: 4500, errorLabel: i18n.cardRequestTimeout });
          return;
        }
        throw new Error(i18n.locateUnsupported);
      } catch (err) {
        showFeedback(i18n.openPaneFailedPrefix + (err?.message || i18n.unknownActionError), true);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function onIncomingHostMessage(data) {
      if (!data || typeof data !== 'object') return;

      if (data.type === 'AGENT_THINGS_AUTH_RESPONSE' && data.nonce) {
        hostHandshakePending = false;
        hostHandshakePromise = null;
        const req = pendingActions.get(data.nonce);
        if (req) {
          clearTimeout(req.timer);
          pendingActions.delete(data.nonce);
          if (data.origin) serviceOrigin = data.origin;
          if (data.ticket) authTicket = data.ticket;
          req.resolve(data);
        }
        return;
      }

      if ((data.type === 'AGENT_THINGS_ACTION_RESULT' || data.type === 'AGENT_THINGS_LOCATE_RESULT') && data.nonce) {
        const req = pendingActions.get(data.nonce);
        if (req) {
          clearTimeout(req.timer);
          pendingActions.delete(data.nonce);
          const actionOk = data.success !== undefined ? Boolean(data.success) : Boolean(data.located);
          if (actionOk) {
            req.resolve(data.data || (data.message ? { message: data.message } : {}));
          } else {
            const err = new Error(data.error || data.message || i18n.cardOpFailed);
            err.isHostBusinessError = true;
            req.reject(err);
          }
        }
        return;
      }
    }

    function requestHostAuth() {
      if (hostHandshakePromise) return hostHandshakePromise;
      const isInitialHandshake = !hostChannelPort;
      if (isInitialHandshake) {
        hostHandshakePending = true;
      }
      const promise = new Promise((resolve, reject) => {
        const nonce = 'auth-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        const timer = setTimeout(() => {
          pendingActions.delete(nonce);
          if (isInitialHandshake || (hostChannelPort && !authTicket)) {
            hostHandshakePending = false;
            try { hostChannelPort?.close?.(); } catch (_) {}
            hostChannelPort = null;
          }
          if (hostHandshakePromise === promise) hostHandshakePromise = null;
          reject(new Error(i18n.cardTimeout));
        }, 8000);

        pendingActions.set(nonce, { resolve, reject, timer });

        try {
          // 若已有绑定的专属端口（后台重启换票场景），直接通过原端口原路发送换票请求，不重新广播替换端口
          if (hostChannelPort) {
            try {
              hostChannelPort.postMessage({
                type: 'AGENT_THINGS_AUTH_REQUEST',
                conversationId: conversationId,
                nonce: nonce,
              });
              return;
            } catch (_) {
              try { hostChannelPort.close(); } catch (_) {}
              hostChannelPort = null;
              hostHandshakePending = true;
            }
          }

          // 首次握手：创建 MessageChannel 并在窗口上携带 loadToken 转移 port2
          if (typeof MessageChannel !== 'undefined') {
            const channel = new MessageChannel();
            hostChannelPort = channel.port1;
            hostChannelPort.onmessage = (event) => onIncomingHostMessage(event.data);
            window.parent.postMessage({
              type: 'AGENT_THINGS_AUTH_REQUEST',
              conversationId: conversationId,
              nonce: nonce,
              loadToken: (typeof window !== 'undefined' && window.__agentThingsLoadToken) ? window.__agentThingsLoadToken : (connection?.loadToken || null),
            }, '*', [channel.port2]);
          } else {
            clearTimeout(timer);
            pendingActions.delete(nonce);
            hostHandshakePending = false;
            if (hostHandshakePromise === promise) hostHandshakePromise = null;
            reject(new Error(i18n.cardAuthUnavailable));
            return;
          }
        } catch (err) {
          clearTimeout(timer);
          pendingActions.delete(nonce);
          if (isInitialHandshake) {
            hostHandshakePending = false;
            try { hostChannelPort?.close?.(); } catch (_) {}
            hostChannelPort = null;
          }
          if (hostHandshakePromise === promise) hostHandshakePromise = null;
          reject(err);
        }
      });
      hostHandshakePromise = promise;
      return promise;
    }

    window.addEventListener('message', (event) => {
      try {
        onIncomingHostMessage(event.data);
      } catch (_) {}
    });

    function buildAppliedSessionSnapshot(replySession, fallback) {
      const pending = pendingRemoteSnapshot;
      const pendingRev = typeof pending?.revision === 'number' ? pending.revision : -1;
      const replyRev = typeof replySession?.recordRevision === 'number' ? replySession.recordRevision : -1;
      const hasNewerPending = Boolean(pending && (replyRev < 0 || pendingRev >= replyRev));
      return {
        state: hasNewerPending ? pending.state : (replySession?.state || fallback.state),
        progress: hasNewerPending ? pending.progress : (replySession && 'progress' in replySession ? replySession.progress : fallback.progress),
        note: hasNewerPending ? pending.note : (replySession && 'note' in replySession ? replySession.note : fallback.note),
        summary: hasNewerPending
          ? pending.summary
          : ((replySession && 'summary' in replySession ? replySession.summary : fallback.summary) || ''),
        source: hasNewerPending ? pending.source : (replySession?.source || fallback.source || 'manual'),
        updatedAt: hasNewerPending ? pending.updatedAt : (replySession?.updatedAt || fallback.updatedAt || new Date().toISOString()),
        tasks: (hasNewerPending ? pending.tasks : null) || replySession?.tasks || pending?.tasks,
        title: (hasNewerPending ? pending.title : null) || replySession?.title || pending?.title,
        revision: hasNewerPending ? pending.revision : (replyRev >= 0 ? replyRev : fallback.revision),
      };
    }

    async function onSaveRecord() {
      const btn = document.getElementById('btnSaveRecord');
      const noteVal = document.getElementById('txtNote')?.value ?? '';
      if (saveSwitchTimer) {
        clearTimeout(saveSwitchTimer);
        saveSwitchTimer = null;
      }
      try {
        if (btn) btn.disabled = true;
        showFeedback(i18n.savingFeedback);
        const submittedState = currentState;
        const submittedProgress = currentProgress;
        const reply = await sendProxyAction('update', {
          expectedRevision: draftBaseRevision,
          record: {
            state: submittedState,
            progress: submittedProgress,
            note: noteVal
          }
        });
        const replySession = reply?.session || null;
        const newRev = replySession?.recordRevision;
        if (typeof newRev === 'number') {
          savedRevision = newRev;
          draftBaseRevision = newRev;
          currentRevision = newRev;
        }
        isFormDirty = false;
        hideConflictNotice();
        const applied = buildAppliedSessionSnapshot(replySession, {
          state: submittedState,
          progress: submittedProgress,
          note: noteVal,
          summary: noteVal,
          source: 'manual',
          revision: currentRevision,
        });
        pendingRemoteSnapshot = null;
        applyFullProgressToUI(applied);
        showFeedback(i18n.savedFeedback);
        saveSwitchTimer = setTimeout(function() {
          saveSwitchTimer = null;
          switchToOverview();
        }, 600);
      } catch (err) {
        const isConflict = err.message && (err.message.includes('其他窗口更新') || err.message.includes('another window') || err.message.includes('版本已被') || err.message.includes('409') || err.message.includes('conflict') || err.message.includes('revision mismatch'));
        if (isConflict) {
          showConflictNotice(i18n.conflictBanner);
        } else {
          showFeedback(i18n.saveFailedPrefix + err.message, true);
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function onClearClick() {
      if (!confirm(i18n.clearConfirm)) return;
      if (saveSwitchTimer) {
        clearTimeout(saveSwitchTimer);
        saveSwitchTimer = null;
      }
      try {
        showFeedback(i18n.clearingFeedback);
        const reply = await sendProxyAction('clear', {
          expectedRevision: draftBaseRevision,
        });
        const replySession = reply?.session || null;
        const newRev = typeof replySession?.recordRevision === 'number' ? replySession.recordRevision : 0;
        savedRevision = newRev;
        draftBaseRevision = newRev;
        currentRevision = newRev;
        isFormDirty = false;
        hideConflictNotice();
        const applied = buildAppliedSessionSnapshot(replySession, {
          state: 'unstarted',
          progress: null,
          note: '',
          summary: '',
          source: 'manual',
          revision: newRev,
        });
        pendingRemoteSnapshot = null;
        applyFullProgressToUI(applied);
        showFeedback(i18n.clearedFeedback);
      } catch (err) {
        showFeedback(i18n.clearFailedPrefix + err.message, true);
      }
    }

    function handleRemoteSessionUpdate(payload) {
      if (!payload) return;
      const s = payload.session || payload;
      const effectiveProgress = typeof s.progress === 'number' ? s.progress : typeof s.progress?.progress === 'number' ? s.progress.progress : (typeof s === 'number' ? s : null);
      const effectiveState = s.state || s.progress?.state || (effectiveProgress === 100 ? 'completed' : (effectiveProgress > 0 ? 'unfinished' : 'unstarted'));
      const effectiveTasks = Array.isArray(s.tasks) ? s.tasks : (Array.isArray(s.progress?.tasks) ? s.progress.tasks : (s.analysis?.ledger?.tasks || []));
      const effectiveNote = s.note || s.progress?.note || '';
      const effectiveSummary = s.summary || s.progress?.summary || s.analysis?.ledger?.summary || '';
      const effectiveTitle = s.title || s.progress?.title || '';
      const effectiveSource = s.source || s.progress?.source || (s.analysis || s.savedAnalysis ? 'analysis' : 'manual');
      const effectiveUpdatedAt = s.updatedAt || s.progress?.updatedAt || s.analysisStatus?.finishedAt || '';

      const isRemoteClear = s.recordRevision === 0 && effectiveProgress === null && !effectiveNote;
      if (isRemoteClear) {
        savedRevision = 0;
      } else if (typeof s.recordRevision === 'number') {
        savedRevision = Math.max(savedRevision, s.recordRevision);
      } else if (typeof s.progress?.revision === 'number') {
        savedRevision = Math.max(savedRevision, s.progress.revision);
      } else if (typeof s.revision === 'number') {
        savedRevision = Math.max(savedRevision, s.revision);
      }

      const nextSnapshot = {
        state: effectiveState,
        progress: effectiveProgress,
        tasks: effectiveTasks,
        note: effectiveNote,
        summary: effectiveSummary,
        title: effectiveTitle,
        source: effectiveSource,
        updatedAt: effectiveUpdatedAt,
        revision: savedRevision,
      };

      // Cache latest remote snapshot even during dirty form edits so it renders on exit/save/clear
      if (isFormDirty) {
        pendingRemoteSnapshot = nextSnapshot;
      } else {
        currentRevision = savedRevision;
        draftBaseRevision = savedRevision;
        pendingRemoteSnapshot = null;
      }

      const analyzing = Boolean(s.analyzing || s.analysisStatus?.status === 'pending');
      isSessionAnalyzing = analyzing;
      const analysisStatus = s.analysisStatus;
      const btnAnalyze = document.getElementById('btnAnalyze');
      if (btnAnalyze) {
        if (analyzing) {
          btnAnalyze.disabled = true;
          btnAnalyze.textContent = i18n.btnUpdating;
        } else {
          btnAnalyze.disabled = ['waiting', 'installing'].includes(currentUpdateInfo?.update?.stage);
          btnAnalyze.textContent = i18n.btnUpdate;
          if (analysisStatus?.status === 'failed') {
            showFeedback(i18n.analysisNotDonePrefix + (describeAnalysisError(analysisStatus.error) || i18n.analysisAbnormal), true);
          }
        }
      }

      // Apply to DOM immediately when not in dirty edit mode
      if (!isFormDirty) {
        applyFullProgressToUI(nextSnapshot);
      }
    }

    function applyFullProgressToUI(data) {
      if (!data) return;
      currentRevision = data.revision ?? currentRevision;
      const nextState = data.state || (data.progress === 100 ? 'completed' : data.progress > 0 ? 'unfinished' : 'unstarted');
      const nextProgress = data.progress ?? null;

      if (!isFormDirty) {
        currentState = nextState;
        currentProgress = nextProgress;
        updateProgressVal(currentProgress);
        selectState(currentState, true);
        const noteInput = document.getElementById('txtNote');
        if (noteInput) noteInput.value = data.note || '';
        const noteOpenLabel = document.getElementById('noteOpenLabel');
        if (noteOpenLabel) noteOpenLabel.textContent = data.note ? i18n.editLabel : i18n.addLabel;
      }

      if (data.title && data.title !== '当前会话' && data.title !== 'Current session') {
        const titleEl = document.getElementById('cardTitle');
        if (titleEl) {
          titleEl.textContent = data.title;
          titleEl.title = data.title;
        }
      }

      const scoreEl = document.getElementById('overviewScoreNumber');
      if (scoreEl) scoreEl.textContent = currentProgress !== null ? currentProgress : '—';
      const scoreUnit = document.querySelector('.score-unit');
      if (scoreUnit) scoreUnit.hidden = currentProgress === null;

      const labelEl = document.getElementById('overviewStatusLabel');
      if (labelEl) labelEl.textContent = labels[currentState] || currentState;
      const dotEl = document.getElementById('overviewDot');
      if (dotEl) {
        dotEl.style.borderColor = colors[currentState] || colors.unstarted;
        dotEl.style.background = 'transparent';
      }

      const meterEl = document.getElementById('overviewMeter');
      if (meterEl) {
        const prog = currentProgress != null ? Math.max(0, Math.min(100, currentProgress)) : 0;
        meterEl.style.setProperty('--fill', prog + '%');
        meterEl.style.setProperty('--mark', colors[currentState] || colors.unstarted);
      }

      const totalCount = data.totalTasks ?? data.tasks?.length ?? 0;
      const doneCount = data.completedTasks ?? data.tasks?.filter(function(t) { return t.status === 'done'; }).length ?? 0;
      const totalsEl = document.getElementById('overviewTotals');
      if (totalsEl) {
        totalsEl.textContent = totalCount > 0 ? fmt('totalsPattern', { done: doneCount, total: totalCount }) : i18n.noTasksYet;
      }

      const tsEl = document.getElementById('overviewTimestamp');
      if (tsEl && data.updatedAt) {
        const dt = new Date(data.updatedAt);
        if (!isNaN(dt.getTime())) {
          tsEl.textContent = (dt.getMonth() + 1) + '/' + dt.getDate() + ' ' + String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0');
        }
      }

      const sourceEl = document.getElementById('overviewSourceLabel');
      if (sourceEl && data.source) {
        sourceEl.textContent = data.source === 'analysis' ? i18n.sourceAuto : i18n.sourceManual;
      }

      const summaryText = data.summary || data.note || '';
      const summaryBlock = document.getElementById('summaryBlock');
      const summaryEl = document.getElementById('overviewSummary');
      if (summaryEl) {
        if (summaryText) {
          summaryEl.textContent = summaryText;
          if (summaryBlock) summaryBlock.hidden = false;
        } else if ('summary' in data || 'note' in data) {
          summaryEl.textContent = '';
          if (summaryBlock) summaryBlock.hidden = true;
        }
      }
      checkSummaryOverflow();

      const titleProgress = document.getElementById('titleProgress');
      if (titleProgress) {
        const color = colors[currentState] || colors.unstarted;
        const hasProgress = currentProgress !== null && currentProgress !== undefined && Number.isFinite(currentProgress);
        const progVal = hasProgress ? Math.max(0, Math.min(100, currentProgress)) : 0;

        let piePath = '';
        if (hasProgress && progVal > 0) {
          const angle = (progVal / 100) * Math.PI * 2;
          const x = (12 + 7.4 * Math.sin(angle)).toFixed(2);
          const y = (12 - 7.4 * Math.cos(angle)).toFixed(2);
          piePath = progVal === 100
            ? '<path d="M12 4.6a7.4 7.4 0 1 1 0 14.8a7.4 7.4 0 1 1 0-14.8" fill="' + color + '" class="progress-pie"/>'
            : '<path d="M12 12L12 4.6A7.4 7.4 0 ' + (progVal > 50 ? 1 : 0) + ' 1 ' + x + ' ' + y + 'Z" fill="' + color + '" class="progress-pie"/>';
        }

        const isHundred = progVal === 100;
        const fontSize = isHundred ? '5.8px' : '6.4px';
        const letterSpacing = isHundred ? '-0.3px' : '-0.2px';

        titleProgress.innerHTML = '<svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true" style="overflow:visible">' +
          '<circle cx="12" cy="12" r="10" fill="none" stroke="' + color + '" stroke-width="1.6" opacity="' + (hasProgress ? '1' : '0.85') + '"/>' +
          piePath +
          '<text x="12" y="12.4" text-anchor="middle" dominant-baseline="middle" fill="' + color + '" class="' + (hasProgress ? '' : 'progress-unknown') + '" style="font:600 ' + fontSize + ' -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:' + letterSpacing + ';font-variant-numeric:tabular-nums">' + (hasProgress ? (progVal + '%') : '—') + '</text>' +
          '</svg>';
      }

      if (Array.isArray(data.tasks)) {
        const remaining = data.tasks.filter(function(t) { return t.status !== 'done'; });
        const completed = data.tasks.filter(function(t) { return t.status === 'done'; });

        const remainingHeading = document.getElementById('remainingTasksHeading');
        if (remainingHeading) remainingHeading.textContent = fmt('remainingHeadingPattern', { count: remaining.length });

        const toggleBtn = document.getElementById('btnToggleAllRemaining');
        if (toggleBtn) {
          toggleBtn.hidden = remaining.length <= 3;
          toggleBtn.textContent = fmt('showAllCountPattern', { count: remaining.length });
          toggleBtn.setAttribute('data-expanded', 'false');
        }

        const historyCount = document.getElementById('historyCount');
        if (historyCount) historyCount.textContent = fmt('countArrowPattern', { count: completed.length });

        const uncompletedList = document.getElementById('uncompletedTasksList');
        if (uncompletedList) {
          let html = '';
          if (data.tasks.length === 0) {
            html = '<div class="empty">' + escapeHtml(i18n.emptyNoTasks) + '</div>';
          } else if (remaining.length === 0) {
            html = '<div class="empty">' + escapeHtml(i18n.emptyNoRemaining) + '</div>';
          }
          html += remaining.map(function(task, idx) {
            const hasSource = Boolean(task.source && (task.source.locator || task.source.turnId));
            const badge = taskLabels[task.status] || task.status;
            const titleText = task.title || task.summary || i18n.untitledTask;
            return '<div class="task-row ' + (idx >= 3 ? 'remaining-hidden' : '') + '" data-status="' + escapeHtml(task.status) + '" tabindex="0" ' + (idx >= 3 ? 'hidden' : '') + '>' +
              '<span class="task-dot"></span>' +
              '<div class="task-content">' +
                '<div class="task-title">' + escapeHtml(titleText) + '</div>' +
                '<div class="task-meta">' + escapeHtml(badge) + '</div>' +
              '</div>' +
              (hasSource ? '<div class="task-source"><button type="button" aria-label="' + escapeHtml(i18n.viewSourceAriaPrefix + titleText) + '" data-source="' + escapeHtml(JSON.stringify(task.source)) + '" onclick="onSourceClick(this)">' + escapeHtml(i18n.viewSource) + '</button></div>' : '') +
            '</div>';
          }).join('');
          uncompletedList.innerHTML = html;
        }

        const historyList = document.getElementById('historyList');
        if (historyList) {
          let html = '';
          if (completed.length === 0) {
            html = '<div class="empty">' + escapeHtml(i18n.emptyCompleted) + '</div>';
          }
          html += completed.map(function(task) {
            const hasSource = Boolean(task.source && (task.source.locator || task.source.turnId));
            const titleText = task.title || task.summary || i18n.completedTaskFallback;
            return '<div class="task-row" data-status="done" tabindex="0">' +
              '<span class="task-dot"></span>' +
              '<div class="task-content">' +
                '<div class="task-title">' + escapeHtml(titleText) + '</div>' +
                '<div class="task-meta">' + escapeHtml(taskLabels.done || 'done') + '</div>' +
              '</div>' +
              (hasSource ? '<div class="task-source"><button type="button" aria-label="' + escapeHtml(i18n.viewSourceAriaPrefix + titleText) + '" data-source="' + escapeHtml(JSON.stringify(task.source)) + '" onclick="onSourceClick(this)">' + escapeHtml(i18n.viewSource) + '</button></div>' : '') +
            '</div>';
          }).join('');
          historyList.innerHTML = html;
        }
      }

      if (hostChannelPort) {
        try {
          hostChannelPort.postMessage({
            type: 'AGENT_THINGS_CARD_UPDATED',
            conversationId: conversationId,
            progress: currentProgress,
            revision: currentRevision,
            state: currentState,
          });
        } catch (_) {}
      }
    }

    async function onAnalyzeClick() {
      const btn = document.getElementById('btnAnalyze');
      try {
        if (btn) {
          btn.disabled = true;
          btn.textContent = i18n.btnUpdating;
        }
        showFeedback(i18n.startingAnalysisFeedback);
        await sendProxyAction('analyze', {});
      } catch (err) {
        showFeedback(i18n.updateFailedPrefix + err.message, true);
        if (btn) {
          btn.disabled = false;
          btn.textContent = i18n.btnUpdate;
        }
      }
    }

    function renderUpdateUi(info) {
      if (info !== undefined) currentUpdateInfo = info;
      const effectiveInfo = currentUpdateInfo || {
        currentVersion: connection?.packageVersion || '',
        available: false,
        command: 'npx agent-things@latest',
        update: null,
      };
      const banner = computeUpdateBannerState(effectiveInfo, i18n, {
        starting: upgradeStarting,
        checking: updateChecking,
        connectionError: updateConnectionError,
        manualCheckStatus: manualCheckStatus,
        checkError: manualCheckError,
      });
      const box = document.getElementById('appUpdateBox');
      const labelEl = document.getElementById('appUpdateLabel');
      const upgradeEl = document.getElementById('btnAppUpdate');
      const detailEl = document.getElementById('appUpdateDetail');
      const versionBarEl = document.getElementById('versionBar');
      const versionTextEl = document.getElementById('versionBarText');
      const checkBtnEl = document.getElementById('btnCheckUpdate');
      if (box) {
        box.hidden = !banner.visible;
        box.setAttribute('data-failed', String(banner.failed));
      }
      if (labelEl) labelEl.textContent = banner.label;
      if (upgradeEl) {
        upgradeEl.textContent = banner.buttonText;
        upgradeEl.disabled = banner.buttonDisabled;
      }
      if (detailEl) {
        detailEl.textContent = banner.detail;
        detailEl.hidden = !banner.detail;
      }
      if (versionBarEl) {
        versionBarEl.hidden = !(banner.showVersionBar && (effectiveInfo.currentVersion || banner.checking || banner.checkFailed));
        versionBarEl.setAttribute('data-failed', String(banner.checkFailed));
      }
      if (versionTextEl) versionTextEl.textContent = banner.versionText;
      if (checkBtnEl) {
        checkBtnEl.textContent = banner.checkButtonText;
        checkBtnEl.disabled = banner.checkDisabled;
      }
      const btnAnalyze = document.getElementById('btnAnalyze');
      if (btnAnalyze) {
        btnAnalyze.disabled = isSessionAnalyzing || ['waiting', 'installing'].includes(currentUpdateInfo?.update?.stage);
      }
      return banner.active;
    }

    async function pollAppUpdate() {
      if (updateTimer) {
        clearTimeout(updateTimer);
        updateTimer = null;
      }
      try {
        const reply = await sendProxyAction('app-update-info', {});
        const info = reply?.updateInfo ?? null;
        updateConnectionError = '';
        if (info?.available) {
          manualCheckStatus = '';
          manualCheckError = '';
        }
        const active = renderUpdateUi(info);
        updateTimer = setTimeout(pollAppUpdate, active ? 2000 : 60000);
      } catch (err) {
        updateConnectionError = err?.message || i18n.cardOpFailed;
        if (currentUpdateInfo) renderUpdateUi(currentUpdateInfo);
        updateTimer = setTimeout(pollAppUpdate, 5000);
      }
    }

    async function onCheckUpdateClick() {
      if (updateChecking) return;
      if (updateTimer) {
        clearTimeout(updateTimer);
        updateTimer = null;
      }
      if (manualCheckTimer) {
        clearTimeout(manualCheckTimer);
        manualCheckTimer = null;
      }
      updateChecking = true;
      manualCheckStatus = '';
      manualCheckError = '';
      renderUpdateUi();
      try {
        const reply = await sendProxyAction('app-update-info', { force: true });
        const info = reply?.updateInfo ?? null;
        updateChecking = false;
        updateConnectionError = '';
        if (info?.checkError && !info?.available) {
          manualCheckStatus = 'failed';
          manualCheckError = info.checkError;
        } else if (!info?.available) {
          manualCheckStatus = 'latest';
          manualCheckTimer = setTimeout(function() {
            manualCheckTimer = null;
            if (manualCheckStatus === 'latest') {
              manualCheckStatus = '';
              renderUpdateUi();
            }
          }, 5000);
        }
        const active = renderUpdateUi(info);
        updateTimer = setTimeout(pollAppUpdate, active ? 2000 : 60000);
      } catch (err) {
        updateChecking = false;
        manualCheckStatus = 'failed';
        manualCheckError = err?.message || i18n.cardOpFailed;
        renderUpdateUi();
        updateTimer = setTimeout(pollAppUpdate, 60000);
      }
    }

    async function onUpgradeClick() {
      const upgradeEl = document.getElementById('btnAppUpdate');
      if (upgradeEl?.disabled || upgradeStarting) return;
      if (updateTimer) {
        clearTimeout(updateTimer);
        updateTimer = null;
      }
      upgradeStarting = true;
      manualCheckStatus = '';
      manualCheckError = '';
      renderUpdateUi();
      try {
        const reply = await sendProxyAction('app-update-start', {});
        upgradeStarting = false;
        updateConnectionError = '';
        renderUpdateUi(reply?.updateInfo ?? null);
      } catch (err) {
        upgradeStarting = false;
        updateConnectionError = err?.message || i18n.cardOpFailed;
        renderUpdateUi();
      }
      updateTimer = setTimeout(pollAppUpdate, 1000);
    }

    async function initEventStream() {
      if (sseReconnectTimer) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
      }
      if (sseSource) {
        try { sseSource.close(); } catch (_) {}
        sseSource = null;
      }

      try {
        const auth = await requestHostAuth();
        if (!auth?.ticket || !auth?.origin) {
          scheduleReconnect();
          return;
        }
        authTicket = auth.ticket;
        serviceOrigin = auth.origin;
        if (!updatePollingStarted && hostChannelPort) {
          updatePollingStarted = true;
          void pollAppUpdate();
        }

        const sseUrl = auth.origin + '/session/events?id=' + encodeURIComponent(conversationId) + '&ticket=' + encodeURIComponent(auth.ticket);
        const es = new EventSource(sseUrl);
        sseSource = es;

        es.addEventListener('snapshot', function(ev) {
          try {
            const data = JSON.parse(ev.data);
            handleRemoteSessionUpdate(data);
          } catch (_) {}
        });

        es.addEventListener('change', function(ev) {
          try {
            const data = JSON.parse(ev.data);
            handleRemoteSessionUpdate(data);
          } catch (_) {}
        });

        es.onerror = function() {
          try { es.close(); } catch (_) {}
          sseSource = null;
          scheduleReconnect();
        };
      } catch (_) {
        scheduleReconnect();
      }
    }

    function scheduleReconnect() {
      if (sseReconnectTimer) return;
      sseReconnectTimer = setTimeout(function() {
        sseReconnectTimer = null;
        initEventStream();
      }, 2000);
    }

    function setupScrollListener() {
      const panel = document.getElementById('panelBody');
      const shell = document.getElementById('agentThingsCard');
      if (!panel || !shell) return;
      panel.addEventListener('scroll', function() {
        const isScrolled = panel.scrollTop > 8;
        shell.classList.toggle('is-scrolled', isScrolled);
      }, { passive: true });
    }

    function setupHostAutoResize() {
      // Built-in host resize reporting so inline embeds expand beyond the 200px default after srcdoc verification strips host wrappers.
      if (!window.parent || window.parent === window) return function() {};
      const MIN_HEIGHT = 24;
      const MAX_HEIGHT = 20000;
      const SLACK = 4;
      const WINDOW_MS = 2000;
      const MAX_UPDATES_PER_WINDOW = 40;
      const MAX_DISTINCT_HEIGHTS = 8;
      const COOLDOWN_MS = 2000;
      let lastHeight = -1;
      let updates = [];
      let frozen = false;
      let rafId = null;

      function sendHeight(rawHeight) {
        if (frozen) return;
        let height = Math.ceil(rawHeight);
        if (!(height > 0)) height = 0;
        if (height > MAX_HEIGHT) height = MAX_HEIGHT;
        if (height < MIN_HEIGHT) height = MIN_HEIGHT;
        if (lastHeight >= 0 && Math.abs(height - lastHeight) <= SLACK) return;

        const now = Date.now();
        updates.push({ t: now, h: height });
        while (updates.length && now - updates[0].t > WINDOW_MS) {
          updates.shift();
        }
        if (updates.length > MAX_UPDATES_PER_WINDOW) {
          const seen = {};
          let distinct = 0;
          for (let i = 0; i < updates.length; i++) {
            if (!seen[updates[i].h]) {
              seen[updates[i].h] = true;
              distinct++;
            }
          }
          if (distinct <= MAX_DISTINCT_HEIGHTS) {
            frozen = true;
            updates = [];
            setTimeout(function() {
              frozen = false;
              measure();
            }, COOLDOWN_MS);
            return;
          }
        }

        lastHeight = height;
        try {
          window.parent.postMessage({ type: 'RESIZE', height: height }, '*');
        } catch (_) {}
      }

      function measure() {
        const body = document.body;
        const shell = document.getElementById('agentThingsCard');
        let margins = 0;
        if (body && typeof getComputedStyle === 'function') {
          try {
            const style = getComputedStyle(body);
            margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
          } catch (_) {}
        }
        const bodyHeight = body ? Math.max(body.scrollHeight || 0, body.offsetHeight || 0) : 0;
        const shellRect = shell && typeof shell.getBoundingClientRect === 'function' ? shell.getBoundingClientRect() : null;
        const shellHeight = shell
          ? Math.max(shell.scrollHeight || 0, shell.offsetHeight || 0, shellRect ? (shellRect.height || 0) : 0)
          : 0;
        const content = Math.max(bodyHeight, shellHeight) + margins;
        if (content > 0) sendHeight(content + SLACK);
      }

      function scheduleMeasure() {
        if (typeof requestAnimationFrame === 'function') {
          if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(function() {
            rafId = null;
            measure();
          });
        } else {
          measure();
        }
      }

      if (typeof ResizeObserver === 'function') {
        try {
          const observer = new ResizeObserver(scheduleMeasure);
          const shell = document.getElementById('agentThingsCard');
          if (document.body) observer.observe(document.body);
          if (shell && shell !== document.body) observer.observe(shell);
        } catch (_) {}
      }

      if (typeof window.addEventListener === 'function') {
        window.addEventListener('load', measure);
      }
      if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
        document.fonts.ready.then(measure);
      }

      measure();
      return measure;
    }

    function normalizeCardHex(raw) {
      if (typeof raw !== 'string') return '';
      const s = raw.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
      if (/^#[0-9a-fA-F]{3}$/.test(s)) return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toUpperCase();
      const m = s.match(/^rgba?\\(\\s*(\\d{1,3})\\s*[,\\s]\\s*(\\d{1,3})\\s*[,\\s]\\s*(\\d{1,3})/i);
      if (!m) return '';
      return '#' + [m[1], m[2], m[3]].map(n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')).join('').toUpperCase();
    }

    function applyHostThemeMode(rawMode, rawBg) {
      let mode = rawMode === 'light' || rawMode === 'dark' ? rawMode : '';
      if (!mode && typeof rawBg === 'string' && rawBg.trim()) {
        const bgHex = normalizeCardHex(rawBg);
        if (bgHex) {
          const r = parseInt(bgHex.slice(1, 3), 16), g = parseInt(bgHex.slice(3, 5), 16), b = parseInt(bgHex.slice(5, 7), 16);
          mode = (0.299 * r + 0.587 * g + 0.114 * b) > 130 ? 'light' : 'dark';
        }
      }
      if (mode) {
        document.documentElement.setAttribute('data-color-mode', mode);
        document.documentElement.style.colorScheme = mode;
      }
      return mode;
    }

    function applyHostAccent(rawPrimary, rawFg) {
      const hex = normalizeCardHex(rawPrimary);
      if (!hex) return;
      const rootStyle = document.documentElement.style;
      rootStyle.setProperty('--accent', hex);
      const rgb = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
      const lum = rgb.reduce((acc, c, i) => {
        const srgb = c / 255;
        const lin = srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
        return acc + lin * (i === 0 ? 0.2126 : i === 1 ? 0.7152 : 0.0722);
      }, 0);
      const isLightInk = lum > 0.45;
      const mixHex = (tRgb, weight) => '#' + rgb.map((c, i) => Math.max(0, Math.min(255, Math.round(c * weight + tRgb[i] * (1 - weight)))).toString(16).padStart(2, '0')).join('').toUpperCase();
      const docMode = document.documentElement.getAttribute('data-color-mode');
      const hostIsLight = docMode ? docMode === 'light' : !window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      const darkTarget = isLightInk || hostIsLight ? [0, 0, 0] : [255, 255, 255];
      rootStyle.setProperty('--accent-hover', mixHex(darkTarget, 0.88));
      rootStyle.setProperty('--accent-pressed', mixHex(darkTarget, 0.78));
      const fgHex = normalizeCardHex(rawFg);
      rootStyle.setProperty('--on-accent', fgHex || (isLightInk ? '#0D0D0D' : '#FFFFFF'));
    }

    function initCard() {
      if (window.__agentThingsHostTheme) {
        applyHostThemeMode(window.__agentThingsHostTheme);
      }
      if (window.__agentThingsHostAccent) {
        applyHostAccent(window.__agentThingsHostAccent, window.__agentThingsHostAccentFg);
      }
      window.addEventListener('message', function(ev) {
        if (ev?.data?.type === 'THEME_SYNC' && ev.data.cssVariables) {
          const vars = ev.data.cssVariables;
          applyHostThemeMode(vars['--theme-type'], vars['--background']);
          applyHostAccent(vars['--primary'] || vars['--accent'], vars['--primary-foreground']);
        }
      });
      checkSummaryOverflow();
      setupScrollListener();
      setupHostAutoResize();
      initEventStream();
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initCard);
    } else {
      initCard();
    }
  </script>
</body>
</html>`;
}

function getAntigravityHttpConnection(stateFile) {
  const file = stateFile || path.join(os.homedir(), '.gemini', 'antigravity', 'session-status', 'manual-state.json');
  const credsFile = `${file}.http.json`;
  if (!fs.existsSync(credsFile)) return null;
  try {
    const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    return {
      origin: `http://127.0.0.1:${creds.port}`,
    };
  } catch {
    return null;
  }
}

function generateCardArtifact({
  conversationId,
  title,
  record,
  tasks,
  summary,
  revision,
  brainDir,
  artifactDir,
  stateFile,
  loadToken = null,
  connection: passedConnection = null,
  lang,
}) {
  const resolvedLang = lang || readConfiguredLang({ dataDir: stateFile ? path.dirname(stateFile) : undefined });
  const dir = brainDir || artifactDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId);
  fs.mkdirSync(dir, { recursive: true });
  const htmlPath = path.join(dir, 'things-card.html');
  const connection = passedConnection || getAntigravityHttpConnection(stateFile) || {};
  const token = loadToken || passedConnection?.loadToken || connection.loadToken || ('token-' + crypto.randomBytes(16).toString('hex'));
  connection.loadToken = token;
  const html = renderAntigravityCardHtml({
    title,
    conversationId,
    record,
    tasks,
    summary,
    revision,
    connection,
    lang: resolvedLang,
  });
  fs.writeFileSync(htmlPath, html, 'utf8');
  return {
    path: htmlPath,
    embedTag: `<agent-embed src="file://${htmlPath}"></agent-embed>`,
    loadToken: token,
  };
}

module.exports = {
  renderAntigravityCardHtml,
  generateCardArtifact,
  getAntigravityHttpConnection,
  colors,
  labels,
  taskLabels,
};
