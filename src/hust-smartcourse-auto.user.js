// ==UserScript==
// @name         HUST SmartCourse 自动学习助手
// @namespace    local.hust-smartcourse.autostudy
// @version      1.4.0
// @description  仅用于 smartcourse.hust.edu.cn：正常播放或可选秒刷视频、AI（可选官方联网搜索）作答客观题与填空题、确认原生提交、进入下一节，并保存可导出的脱敏诊断日志。
// @author       eightpanda32 and contributors
// @license      MIT
// @homepageURL  https://github.com/eightpanda32/hust-smartcourse-auto
// @supportURL   https://github.com/eightpanda32/hust-smartcourse-auto/issues
// @match        https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/*
// @match        https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.4.0';
  const TARGET_HOST = 'smartcourse.hust.edu.cn';
  const TARGET_PREFIX = '/mooc-smartcourse/mycourse/';
  const CONFIG_KEY = 'hust-smartcourse-auto.config.v1';
  const LEDGER_KEY = 'hust-smartcourse-auto.ledger.v1';
  const RESUME_KEY = 'hust-smartcourse-auto.resume.v1';
  const DIAGNOSTICS_KEY = 'hust-smartcourse-auto.diagnostics.v1';
  const DIAGNOSTICS_MAX_ENTRIES = 400;
  const DIAGNOSTICS_MAX_CHARS = 180000;
  const DIAGNOSTICS_MAX_DATA_CHARS = 16000;
  const ALLOWED_RATES = [1, 1.25, 1.5, 2];

  const DEFAULT_CONFIG = Object.freeze({
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    apiKey: '',
    rate: 2,
    mute: true,
    fastVideo: false,
    webSearch: true,
    maxTokens: 4096,
    answerAttempts: 2,
    quizLoadTimeoutMs: 20000,
    submitTimeoutMs: 30000,
    outcomeTimeoutMs: 90000,
    requestTimeoutMs: 120000
  });

  class UserFacingError extends Error {
    constructor(message, code, details) {
      super(message);
      this.name = 'UserFacingError';
      this.code = code || 'USER_FACING';
      if (details !== undefined) this.details = details;
    }
  }

  class QuizFormatError extends UserFacingError {
    constructor(message, code) {
      super(message, code || 'QUIZ_FORMAT');
      this.name = 'QuizFormatError';
    }
  }

  function cleanText(value) {
    return String(value == null ? '' : value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isTargetLocation(loc) {
    if (!loc) return false;
    return loc.hostname === TARGET_HOST &&
      loc.protocol === 'https:' &&
      String(loc.pathname || '').startsWith(TARGET_PREFIX);
  }

  function isDeepSeekOfficialEndpoint(endpoint) {
    try {
      const parsed = new URL(cleanText(endpoint));
      return parsed.protocol === 'https:' && parsed.hostname === 'api.deepseek.com' && !parsed.port;
    } catch (_) {
      return false;
    }
  }

  function normalizeConfig(input) {
    const src = input && typeof input === 'object' ? input : {};
    const endpoint = cleanText(src.endpoint == null ? DEFAULT_CONFIG.endpoint : src.endpoint);
    let parsed;
    try {
      parsed = new URL(endpoint);
    } catch (_) {
      throw new UserFacingError('API 地址不是有效的 URL，请填写完整的 Chat Completions 地址。', 'CONFIG');
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw new UserFacingError('API 地址必须以 https:// 或 http:// 开头。', 'CONFIG');
    }
    let model = cleanText(src.model == null ? DEFAULT_CONFIG.model : src.model);
    if (!model) throw new UserFacingError('模型名称不能为空。', 'CONFIG');
    const officialSearchEndpoint = isDeepSeekOfficialEndpoint(endpoint);
    // v1.3.x saved configurations predate webSearch. Upgrade the stock DeepSeek
    // configuration once, but leave explicitly configured third-party endpoints untouched.
    if (src.webSearch == null && officialSearchEndpoint && model === 'deepseek-chat') model = 'deepseek-flash';
    const webSearch = src.webSearch == null ? officialSearchEndpoint : src.webSearch === true;
    if (webSearch && !officialSearchEndpoint) {
      throw new UserFacingError('联网搜索仅支持 DeepSeek 官方 HTTPS 接口（api.deepseek.com）。请改用官方接口，或关闭“联网搜索”。', 'CONFIG');
    }
    if (webSearch && model !== 'deepseek-flash') {
      throw new UserFacingError('DeepSeek 联网搜索当前需要使用模型 deepseek-flash。请切换模型，或关闭“联网搜索”。', 'CONFIG');
    }
    const rate = Number(src.rate == null ? DEFAULT_CONFIG.rate : src.rate);
    const bounded = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    return {
      endpoint,
      model: model.slice(0, 200),
      apiKey: cleanText(src.apiKey == null ? DEFAULT_CONFIG.apiKey : src.apiKey),
      rate: ALLOWED_RATES.includes(rate) ? rate : DEFAULT_CONFIG.rate,
      mute: src.mute == null ? DEFAULT_CONFIG.mute : Boolean(src.mute),
      // Opt-in only: older saved configurations and non-boolean values stay in normal playback mode.
      fastVideo: src.fastVideo === true,
      webSearch,
      maxTokens: Math.round(bounded(src.maxTokens, DEFAULT_CONFIG.maxTokens, 256, 8192)),
      answerAttempts: Math.round(bounded(src.answerAttempts, DEFAULT_CONFIG.answerAttempts, 1, 3)),
      quizLoadTimeoutMs: Math.round(bounded(src.quizLoadTimeoutMs, DEFAULT_CONFIG.quizLoadTimeoutMs, 3000, 120000)),
      submitTimeoutMs: Math.round(bounded(src.submitTimeoutMs, DEFAULT_CONFIG.submitTimeoutMs, 3000, 120000)),
      outcomeTimeoutMs: Math.round(bounded(src.outcomeTimeoutMs, DEFAULT_CONFIG.outcomeTimeoutMs, 5000, 600000)),
      requestTimeoutMs: Math.round(bounded(src.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs, 5000, 300000))
    };
  }

  function publicConfig(cfg) {
    return {
      endpoint: cfg.endpoint,
      model: cfg.model,
      hasApiKey: Boolean(cfg.apiKey),
      rate: cfg.rate,
      mute: cfg.mute,
      fastVideo: cfg.fastVideo === true,
      webSearch: cfg.webSearch === true,
      version: VERSION
    };
  }

  // ---------- Persistent, redacted diagnostics ----------

  function redactDiagnosticText(value) {
    let text = String(value == null ? '' : value);
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{4,}=*/gi, 'Bearer [REDACTED]');
    text = text.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
    text = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]:[REDACTED]@');
    text = text.replace(/((?:api[ _-]?key|authorization|access[ _-]?token|refresh[ _-]?token|password|passwd|secret|cookie|set-cookie)\s*["']?\s*[:=：]\s*["']?)([^\s"',;&}]+)/gi, '$1[REDACTED]');
    text = text.replace(/([?&](?:enc|cpi|token|key|api_key|access_token|auth|signature|sig|ticket|sessionid)=)[^&#\s"'<>]+/gi, '$1[REDACTED]');
    return text;
  }

  function sanitizeDiagnosticData(value, depth, seen) {
    const level = depth || 0;
    if (value == null) return null;
    if (typeof value === 'string') return redactDiagnosticText(value).slice(0, 1200);
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return String(value);
    if (typeof value !== 'object') return redactDiagnosticText(value).slice(0, 300);
    if (level >= 5) return '[max-depth]';
    const visited = seen || new Set();
    if (visited.has(value)) return '[cyclic]';
    visited.add(value);
    try {
      if (Array.isArray(value)) {
        return value.slice(0, 50).map(item => sanitizeDiagnosticData(item, level + 1, visited));
      }
      const out = {};
      const keys = Object.keys(value).slice(0, 80);
      for (const key of keys) {
        if (/^(?:api[_-]?key|authorization|cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token)$/i.test(key)) {
          out[key] = '[REDACTED]';
          continue;
        }
        let item;
        try { item = value[key]; } catch (_) { continue; }
        if (item === undefined || typeof item === 'function') continue;
        out[redactDiagnosticText(key).slice(0, 100)] = sanitizeDiagnosticData(item, level + 1, visited);
      }
      return out;
    } catch (_) {
      return '[unserializable]';
    } finally {
      visited.delete(value);
    }
  }

  function safeDiagnosticData(value) {
    if (value == null) return null;
    try {
      const safe = sanitizeDiagnosticData(value, 0, new Set());
      const serialized = JSON.stringify(safe);
      if (serialized == null) return null;
      if (serialized.length > DIAGNOSTICS_MAX_DATA_CHARS) {
        return { truncated: true, serializedLength: serialized.length, preview: serialized.slice(0, DIAGNOSTICS_MAX_DATA_CHARS - 240) };
      }
      return safe;
    } catch (_) {
      return { unavailable: '诊断数据序列化失败' };
    }
  }

  function localDiagnosticTime(at, timeZone) {
    try {
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone: timeZone || undefined,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false
      }).format(new Date(at)).replace('T', ' ');
    } catch (_) {
      return new Date(at).toISOString().replace('T', ' ').replace('Z', ' UTC');
    }
  }

  function formatDiagnosticLog(entries, info) {
    const meta = info || {};
    const list = Array.isArray(entries) ? entries : [];
    const exportedAt = Number.isFinite(Number(meta.exportedAt)) ? Number(meta.exportedAt) : Date.now();
    let timeZone = meta.timeZone || '';
    if (!timeZone) {
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'; } catch (_) { timeZone = 'local'; }
    }
    const lines = [
      'HUST SmartCourse 自动学习助手 - 诊断日志',
      '脚本版本: v' + (meta.version || VERSION),
      '导出时间: ' + localDiagnosticTime(exportedAt, timeZone) + ' (' + timeZone + ')',
      '日志条数: ' + list.length,
      '说明: 日志保存在本机 Tampermonkey 存储中；已尝试隐藏 API Key、Authorization 和常见敏感查询参数。页面文字摘要可能包含课程或题目内容，分享前请先检查。',
      '当前状态: ' + cleanText(meta.status || '（未提供）').slice(0, 500),
      '当前阶段: ' + cleanText(meta.phase || 'unknown') + '；运行中: ' + (meta.running ? '是' : '否') + '；任务: ' + cleanText(meta.jobid || '无'),
      ''
    ];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const level = cleanText(raw.level || 'info').toUpperCase();
      const code = cleanText(raw.code || 'LOG').toUpperCase();
      const at = Number(raw.at);
      const stamp = Number.isFinite(at) ? localDiagnosticTime(at, timeZone) : '时间未知';
      const context = [];
      if (raw.session) context.push('session=' + cleanText(raw.session));
      if (raw.phase) context.push('phase=' + cleanText(raw.phase));
      if (raw.jobid) context.push('job=' + cleanText(raw.jobid));
      lines.push('[' + stamp + '] [' + level + '] [' + code + ']' + (context.length ? ' [' + context.join(', ') + ']' : '') + ' ' + cleanText(redactDiagnosticText(raw.message || '')).slice(0, 1200));
      if (raw.data != null) {
        try {
          const safe = safeDiagnosticData(raw.data);
          const rendered = JSON.stringify(safe, null, 2).slice(0, DIAGNOSTICS_MAX_DATA_CHARS + 200);
          lines.push('  data: ' + rendered.split('\n').join('\n  '));
        } catch (_) {
          lines.push('  data: [无法显示]');
        }
      }
    }
    return lines.join('\n') + '\n';
  }

  function safeDiagnosticFilename(at) {
    const d = new Date(Number.isFinite(Number(at)) ? Number(at) : Date.now());
    const p = n => String(n).padStart(2, '0');
    return 'hust-smartcourse-diagnostics-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.log';
  }

  // ---------- AI prompt / response validation ----------

  function buildMessages(questions, previousReply, problem, options) {
    const searchEnabled = Boolean(options && options.webSearch === true);
    const system = [
      '你是严谨的课程客观题答题助手。请先依据题目、选项与题干独立判断，填写最可能的答案。',
      ...(searchEnabled ? ['当前已开启联网搜索。遇到不确定的教材原文、时政、事实或定义时，可先使用联网搜索核验，再给出答案；不要为了迎合搜索结果而改动有依据的答案。'] : []),
      '只输出一个合法 JSON 对象，不要 Markdown 代码块，不要解释。',
      'JSON 格式必须为 {"answers":[{"id":"题目id","choices":["A"]},{"id":"填空题id","blanks":["第1空答案","第2空答案"]}]}。',
      '每个题目 id 必须出现一次。选择题用 choices，其中的字母必须来自该题选项；单选题和判断题恰好一个字母，多选题至少一个字母。',
      '填空题用 blanks，必须是与 blankCount 等长的字符串数组，按空位顺序给出每个空最可能的简短标准答案；不要写选项字母，不要添加空号、序号或解释。'
    ].join('\n');
    const payload = questions.map(q => q.kind === 'fill' ? {
      id: q.qid,
      type: '填空题',
      stem: q.stem,
      blankCount: q.blanks.length,
      blanks: q.blanks.map((blank, index) => ({ index: index + 1, hint: blank.label }))
    } : {
      id: q.qid,
      type: q.kind === 'multi' ? '多选题' : (q.typeLabel || '单选题'),
      stem: q.stem,
      options: q.options.map(o => ({ letter: o.letter, text: o.text }))
    });
    const user = '请解答以下题目，并严格按系统指定的 JSON 格式返回：\n' + JSON.stringify(payload);
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ];
    if (previousReply != null) {
      messages.push({ role: 'assistant', content: String(previousReply).slice(0, 8000) });
      messages.push({
        role: 'user',
        content: '上一次回答未通过格式校验：' + cleanText(problem).slice(0, 300) +
          '。请重新只输出修正后的完整 JSON 对象。'
      });
    }
    return messages;
  }

  function extractJsonObjects(text) {
    const candidates = [];
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return candidates;
    candidates.push(raw);
    const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fence.exec(raw))) candidates.push(m[1].trim());
    const first = raw.indexOf('{');
    const last = raw.lastIndexOf('}');
    if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
    return [...new Set(candidates)];
  }

  function parseModelOutput(raw, questions) {
    let parsed = null;
    for (const candidate of extractJsonObjects(raw)) {
      try {
        const obj = JSON.parse(candidate);
        if (obj && Array.isArray(obj.answers)) {
          parsed = obj;
          break;
        }
      } catch (_) {
        // Try the next candidate.
      }
    }
    if (!parsed) throw new UserFacingError('模型返回内容不是包含 answers 数组的有效 JSON。', 'AI_FORMAT');
    const byId = new Map();
    for (const item of parsed.answers) {
      if (!item || typeof item !== 'object' || item.id == null) continue;
      const id = String(item.id).trim();
      if (byId.has(id)) throw new UserFacingError('模型对同一题目返回了多条答案：' + id, 'AI_FORMAT');
      byId.set(id, item);
    }
    const result = new Map();
    for (const q of questions) {
      const item = byId.get(String(q.qid));
      if (!item) throw new UserFacingError('模型漏答了题目 ' + q.qid + '。', 'AI_FORMAT');
      if (q.kind === 'fill') {
        let rawBlanks = item.blanks;
        if (rawBlanks == null) rawBlanks = item.answer;
        if (rawBlanks == null) rawBlanks = item.answers;
        if (!Array.isArray(rawBlanks)) {
          throw new UserFacingError('填空题 ' + q.qid + ' 的 blanks 不是数组。', 'AI_FORMAT');
        }
        if (rawBlanks.length !== q.blanks.length) {
          throw new UserFacingError('填空题 ' + q.qid + ' 有 ' + q.blanks.length + ' 个空，但模型返回了 ' + rawBlanks.length + ' 个答案。', 'AI_FORMAT');
        }
        const values = rawBlanks.map((value, index) => {
          if (typeof value !== 'string') {
            throw new UserFacingError('填空题 ' + q.qid + ' 第 ' + (index + 1) + ' 空的答案不是字符串。', 'AI_FORMAT');
          }
          const text = value.trim();
          if (!text) {
            throw new UserFacingError('填空题 ' + q.qid + ' 第 ' + (index + 1) + ' 空的答案是空的。', 'AI_FORMAT');
          }
          return text;
        });
        result.set(q.qid, values);
        continue;
      }
      let rawChoices = item.choices;
      if (rawChoices == null) rawChoices = item.answer;
      if (rawChoices == null) rawChoices = item.answers;
      if (typeof rawChoices === 'string') rawChoices = [rawChoices];
      if (!Array.isArray(rawChoices)) throw new UserFacingError('题目 ' + q.qid + ' 的 choices 不是数组或字符串。', 'AI_FORMAT');
      const allowed = new Set(q.options.map(o => o.letter));
      const picked = [];
      for (const token of rawChoices) {
        if (typeof token !== 'string') throw new UserFacingError('题目 ' + q.qid + ' 的选项不是字母。', 'AI_FORMAT');
        const value = token.trim().toUpperCase().replace(/[.。、]\s*$/, '');
        if (/^[A-Z]$/.test(value)) {
          picked.push(value);
        } else if (q.kind === 'multi' && /^[A-Z]+$/.test(value)) {
          picked.push(...value.split(''));
        } else {
          throw new UserFacingError('题目 ' + q.qid + ' 的选项格式无效：' + token.slice(0, 20), 'AI_FORMAT');
        }
      }
      if (new Set(picked).size !== picked.length) {
        throw new UserFacingError('题目 ' + q.qid + ' 出现了重复选项。', 'AI_FORMAT');
      }
      if (picked.length === 0 || picked.some(letter => !allowed.has(letter))) {
        throw new UserFacingError('题目 ' + q.qid + ' 的答案不在选项范围内。', 'AI_FORMAT');
      }
      if (q.kind === 'single' && picked.length !== 1) {
        throw new UserFacingError('题目 ' + q.qid + ' 是单选/判断题，但模型给出了多个选项。', 'AI_FORMAT');
      }
      result.set(q.qid, picked.slice().sort());
    }
    return result;
  }

  // ---------- Page / DOM inspection ----------

  function safeFrameDocument(frame) {
    if (!frame) return null;
    try {
      return frame.contentDocument || (frame.contentWindow && frame.contentWindow.document) || null;
    } catch (_) {
      return null;
    }
  }

  function collectDocuments(rootDoc) {
    const docs = [];
    const seen = new Set();
    const queue = [rootDoc];
    while (queue.length) {
      const doc = queue.shift();
      if (!doc || seen.has(doc)) continue;
      seen.add(doc);
      docs.push(doc);
      let frames = [];
      try {
        frames = [...doc.querySelectorAll('iframe, frame')];
      } catch (_) {
        continue;
      }
      for (const frame of frames) {
        const child = safeFrameDocument(frame);
        if (child) queue.push(child);
      }
    }
    return docs;
  }

  function findQuizDocument(rootDoc) {
    if (!rootDoc) return null;
    let incomplete = null;
    for (const doc of collectDocuments(rootDoc)) {
      let hasQuiz = false;
      let hasWorkForm = false;
      try {
        hasQuiz = Boolean(doc.querySelector('.TiMu'));
        hasWorkForm = Boolean(doc.getElementById('form1') || doc.querySelector('a.btnSubmit, .btnSubmit'));
      } catch (_) {
        // Ignore inaccessible child documents.
      }
      // On the real learning page the quiz task iframe is a wrapper. Its
      // #frame_content child (sometimes below intermediate wrappers) contains
      // the actual form. Prefer a document with questions over an outer
      // wrapper that only has a loading form or submit control.
      if (hasQuiz) return doc;
      if (!incomplete && hasWorkForm) incomplete = doc;
    }
    return incomplete;
  }

  function findWorkDocument(cardsDoc, preferredFrame) {
    if (!cardsDoc) return null;
    if (preferredFrame) {
      // A freshly opened task has its own frame tree. Search only below this
      // task's iframe: never fall back to another chapter's still-mounted form.
      const ownDoc = safeFrameDocument(preferredFrame);
      return ownDoc ? findQuizDocument(ownDoc) : null;
    }
    return findQuizDocument(cardsDoc);
  }

  function findVideo(doc) {
    if (!doc) return null;
    try {
      return doc.querySelector('video#video_html5_api') || doc.querySelector('video.vjs-tech') || doc.querySelector('video');
    } catch (_) {
      return null;
    }
  }

  function findVideoInFrame(frame) {
    const root = safeFrameDocument(frame);
    if (!root) return { doc: null, video: null };
    // Video modules normally mount the player directly in the task iframe.
    // Some lesson variants add another wrapper iframe; only search inside this
    // task's own frame tree so another video/task can never be triggered.
    for (const doc of collectDocuments(root)) {
      const video = findVideo(doc);
      if (video) return { doc, video };
    }
    return { doc: null, video: null };
  }

  // ---------- Optional instant-video mode ----------
  // This is opt-in only. It mirrors the useful part of HUST-Course-Helper's
  // "秒刷" mode: tell the page's own player that the current video reached its
  // end, let its reportProgress hook return a completed snapshot, and call
  // the page's own ed_complete callback. It does not forge a study duration.

  function pageWindowOf(doc) {
    try {
      let win = doc && doc.defaultView;
      if (win && win.wrappedJSObject) win = win.wrappedJSObject;
      return win || null;
    } catch (_) {
      return null;
    }
  }

  function videoJsPlayerFor(doc, video) {
    const win = pageWindowOf(doc);
    const videojs = win && win.videojs;
    if (!videojs) return { win, videojs: null, player: null };
    let players = [];
    try {
      if (typeof videojs.getAllPlayers === 'function') {
        const all = videojs.getAllPlayers();
        if (Array.isArray(all)) players = all;
        else if (all) players = Array.from(all);
      } else if (videojs.players && typeof videojs.players === 'object') {
        players = Object.keys(videojs.players).map(key => videojs.players[key]);
      }
      if (!players.length && typeof videojs.getPlayer === 'function') {
        const id = video && video.id;
        if (id) {
          const candidate = videojs.getPlayer(id);
          if (candidate) players = [candidate];
        }
      }
    } catch (_) { players = []; }
    const player = players.find(item => {
      if (!item) return false;
      try {
        const el = typeof item.el === 'function' ? item.el() : item.el;
        return el === video || Boolean(el && typeof el.contains === 'function' && el.contains(video));
      } catch (_) { return false; }
    }) || players.find(item => item && typeof item.trigger === 'function') || null;
    return { win, videojs, player };
  }

  function restoreFastVideoPatch(patch) {
    if (!patch) return false;
    try {
      if (patch.kind === 'videojs') {
        if (!patch.patched || !patch.player) return false;
        patch.player.reportProgress = patch.original;
            patch.patched = false;
            return true;
      }
      if (patch.kind === 'bridge') {
        return dispatchFastVideoBridgeEvent(patch, 'hust-smartcourse-fast-restore');
      }
    } catch (_) { /* Best effort; the bridge also restores its own patch on a timer. */ }
    return false;
  }

  function dispatchFastVideoBridgeEvent(patch, name) {
    const doc = patch && patch.doc;
    if (!doc) return false;
    const win = patch.win || pageWindowOf(doc);
    let event;
    try {
      if (win && typeof win.Event === 'function') event = new win.Event(name);
    } catch (_) { event = null; }
    if (!event) {
      event = doc.createEvent('Event');
      event.initEvent(name, false, false);
    }
    doc.dispatchEvent(event);
    return true;
  }

  function cancelFastVideoPatch(patch) {
    if (!patch) return false;
    if (patch.kind === 'bridge') {
      try { return dispatchFastVideoBridgeEvent(patch, 'hust-smartcourse-fast-cancel'); }
      catch (_) { return restoreFastVideoPatch(patch); }
    }
    return restoreFastVideoPatch(patch);
  }

  // Serialized with Function#toString and injected into the video iframe. Keep
  // this function self-contained (no references to helpers in the userscript
  // sandbox): it runs in the page's JavaScript world, where videojs and
  // ed_complete actually live in a sandboxed userscript manager.
  function fastVideoPageBridge(jobid, delayMs) {
    var doc = document;
    var win = window;
    var key = '__hustSmartCourseFastVideo';
    var id = String(jobid);
    var video = null;
    try {
      video = doc.querySelector('video#video_html5_api') || doc.querySelector('video.vjs-tech') || doc.querySelector('video');
    } catch (_) { video = null; }
    if (!video) return;
    var state = win[key];
    if (!state) {
      state = win[key] = { jobid: '', patched: false, player: null, original: null, timers: [], warmJob: '', warmError: '' };
      doc.addEventListener('hust-smartcourse-fast-restore', function () {
        var current = win[key];
        if (!current || !current.patched || !current.player) return;
        try { current.player.reportProgress = current.original; } catch (_) { /* ignore */ }
        current.patched = false;
      });
      doc.addEventListener('hust-smartcourse-fast-cancel', function () {
        var current = win[key];
        if (!current) return;
        var timers = current.timers || [];
        for (var t = 0; t < timers.length; t++) { try { win.clearTimeout(timers[t]); } catch (_) { /* ignore */ } }
        current.timers = [];
        if (current.patched && current.player) {
          try { current.player.reportProgress = current.original; } catch (_) { /* ignore */ }
        }
        current.patched = false;
      });
    }
    function restore() {
      if (!state.patched || !state.player) return;
      try { state.player.reportProgress = state.original; } catch (_) { /* ignore */ }
      state.patched = false;
    }
    function mark(phase, via, duration, patched, completion, error) {
      video.setAttribute('data-hust-fast-job', id);
      video.setAttribute('data-hust-fast-phase', phase);
      if (via !== undefined) video.setAttribute('data-hust-fast-via', via);
      if (duration !== undefined) video.setAttribute('data-hust-fast-duration', String(duration));
      if (patched !== undefined) video.setAttribute('data-hust-fast-patched', patched ? '1' : '0');
      if (completion !== undefined) video.setAttribute('data-hust-fast-completion', completion);
      if (error) video.setAttribute('data-hust-fast-error', String(error).slice(0, 200));
      else video.removeAttribute('data-hust-fast-error');
    }
    var existingJob = video.getAttribute('data-hust-fast-job');
    if (existingJob === id) {
      var existingPhase = video.getAttribute('data-hust-fast-phase');
      if (existingPhase === 'triggered' || existingPhase === 'error') return;
    } else if (existingJob) {
      var oldTimers = state.timers || [];
      for (var old = 0; old < oldTimers.length; old++) { try { win.clearTimeout(oldTimers[old]); } catch (_) { /* ignore */ } }
      state.timers = [];
      restore();
      state.warmJob = '';
      state.warmError = '';
    }
    if (!state.timers) state.timers = [];
    state.jobid = id;
    state.player = null;
    state.original = null;
    state.patched = false;
    var player = null;
    var videojs = win.videojs;
    try {
      if (videojs) {
        var players = [];
        if (typeof videojs.getAllPlayers === 'function') {
          var found = videojs.getAllPlayers();
          if (found) players = Array.prototype.slice.call(found);
        }
        for (var i = 0; i < players.length; i++) {
          var item = players[i];
          try {
            var el = typeof item.el === 'function' ? item.el() : item.el;
            if (el === video || (el && typeof el.contains === 'function' && el.contains(video))) {
              player = item;
              break;
            }
          } catch (_) { /* try the next player */ }
        }
        if (!player) {
          for (var j = 0; j < players.length; j++) {
            if (players[j] && typeof players[j].trigger === 'function') { player = players[j]; break; }
          }
        }
      }
    } catch (_) { player = null; }
    var duration = NaN;
    try { if (player && typeof player.duration === 'function') duration = Number(player.duration()); } catch (_) { /* try media */ }
    if (!(duration > 0 && isFinite(duration))) {
      try { duration = Number(video.duration); } catch (_) { duration = NaN; }
    }
    if (!(duration > 0 && isFinite(duration)) || (videojs && !player)) {
      // A cold video.js player may report duration() === NaN until playback
      // has been requested. Issue one muted play() to start loading metadata;
      // never synthesize completion from this branch.
      if (state.warmJob !== id) {
        state.warmJob = id;
        state.warmError = '';
        try {
          var warmNow = null;
          if (player) {
            try { if (typeof player.muted === 'function') player.muted(true); } catch (_) { /* ignore */ }
            warmNow = typeof player.play === 'function' ? player.play() : null;
          } else {
            video.muted = true;
            warmNow = typeof video.play === 'function' ? video.play() : null;
          }
          if (warmNow && typeof warmNow.catch === 'function') {
            warmNow.catch(function (warmError) {
              if (state.warmJob !== id) return;
              state.warmError = String(warmError && warmError.message || warmError).slice(0, 180);
              try { video.setAttribute('data-hust-fast-warm-error', state.warmError); } catch (_) { /* ignore */ }
            });
          }
        } catch (warmError) {
          state.warmError = String(warmError && warmError.message || warmError).slice(0, 180);
        }
      }
      mark('waiting', player ? 'videojs' : undefined, undefined, undefined, undefined);
      video.setAttribute('data-hust-fast-warmup', state.warmJob === id ? '1' : '0');
      if (state.warmError) video.setAttribute('data-hust-fast-warm-error', state.warmError);
      else video.removeAttribute('data-hust-fast-warm-error');
      return;
    }
    try {
      var via;
      if (player) {
        via = 'videojs';
        state.player = player;
        state.original = player.reportProgress;
        var fake = function () {
          var d = Number(player.duration());
          return { completed: true, duration: d, position: d };
        };
        try {
          player.reportProgress = fake;
          state.patched = player.reportProgress === fake;
        } catch (_) { state.patched = false; }
        try { if (typeof player.muted === 'function') player.muted(true); } catch (_) { /* ignore */ }
        try {
          var played = typeof player.play === 'function' ? player.play() : null;
          if (played && typeof played.catch === 'function') played.catch(function () {});
        } catch (_) { /* trigger may still be possible */ }
        try {
          player.currentTime(duration);
          player.trigger('ended');
        } catch (triggerError) {
          restore();
          mark('error', via, duration, false, undefined, triggerError && triggerError.message || triggerError);
          return;
        }
      } else {
        via = 'html5';
        try { video.muted = true; video.currentTime = duration; } catch (_) { /* ignore */ }
        var ended;
        try { ended = new win.Event('ended'); } catch (_) {
          ended = doc.createEvent('Event');
          ended.initEvent('ended', false, false);
        }
        video.dispatchEvent(ended);
      }
      var completion = 'missing';
      var complete = win.ed_complete;
      if (typeof complete === 'function') {
        completion = 'scheduled';
        var completeTimer = win.setTimeout(function () {
          try { complete.call(win); } catch (completeError) {
            try { video.setAttribute('data-hust-fast-completion-error', String(completeError && completeError.message || completeError).slice(0, 180)); } catch (_) { /* ignore */ }
          }
        }, Math.max(0, Number(delayMs) || 0));
        state.timers.push(completeTimer);
      }
      mark('triggered', via, duration, state.patched, completion);
      // Avoid leaving a fake completion snapshot indefinitely if this job never
      // confirms. Normal confirmation restores it immediately through the event.
      var restoreTimer = win.setTimeout(function () {
        if (state.jobid === id && state.patched) restore();
      }, 30000);
      state.timers.push(restoreTimer);
    } catch (error) {
      restore();
      mark('error', player ? 'videojs' : 'html5', duration, false, undefined, error && error.message || error);
    }
  }

  function triggerFastVideo(video, doc, options) {
    const opts = options || {};
    if (!video || !doc) return { ready: false, ok: false, error: '找不到课程视频元素' };
    const info = videoJsPlayerFor(doc, video);
    const win = info.win;
    const player = info.player;
    let duration = NaN;
    try { if (player) duration = Number(player.duration()); } catch (_) { duration = NaN; }
    if (!(duration > 0 && Number.isFinite(duration))) {
      try { duration = Number(video.duration); } catch (_) { duration = NaN; }
    }
    const durationReady = duration > 0 && Number.isFinite(duration);
    const completionFn = win && typeof win.ed_complete === 'function' ? win.ed_complete.bind(win) : null;
    if (player) {
      if (!durationReady) {
        let warmupAttempted = false;
        let warmupError = '';
        try { video.removeAttribute('data-hust-fast-warm-error'); } catch (_) { /* ignore */ }
        if (opts.allowWarmup !== false) {
          warmupAttempted = true;
          try {
            if (typeof player.muted === 'function') player.muted(true);
            const warming = typeof player.play === 'function' ? player.play() : null;
            if (warming && typeof warming.catch === 'function') {
              warming.catch(err => {
                warmupError = errorText(err);
                try { video.setAttribute('data-hust-fast-warm-error', warmupError); } catch (_) { /* ignore */ }
              });
            }
          } catch (err) {
            warmupError = errorText(err);
            try { video.setAttribute('data-hust-fast-warm-error', warmupError); } catch (_) { /* ignore */ }
          }
        } else {
          try { warmupError = video.getAttribute('data-hust-fast-warm-error') || ''; } catch (_) { /* ignore */ }
        }
        return {
          ready: false, ok: false, phase: 'waiting', error: '等待视频时长加载', via: 'videojs',
          warmupAttempted, warmupError, playerFound: true, videojsAvailable: Boolean(info.videojs)
        };
      }
      let original = null;
      let patched = false;
      const fake = function () {
        let d = duration;
        try { d = Number(player.duration()); } catch (_) { /* use the measured duration */ }
        return { completed: true, duration: d, position: d };
      };
      try {
        original = player.reportProgress;
        player.reportProgress = fake;
        patched = player.reportProgress === fake;
      } catch (_) { patched = false; }
      const patch = { kind: 'videojs', player, original, patched };
      try {
        if (typeof player.muted === 'function') player.muted(true);
        try {
          const played = typeof player.play === 'function' ? player.play() : null;
          if (played && typeof played.catch === 'function') played.catch(() => {});
        } catch (_) { /* an unstarted play() must not block the ended signal */ }
        player.currentTime(duration);
        player.trigger('ended');
      } catch (err) {
        restoreFastVideoPatch(patch);
        return { ready: true, ok: false, via: 'videojs', duration, patched: false, error: errorText(err) };
      }
      return {
        ready: true, ok: true, via: 'videojs', duration, patched,
        patch, completionFn, completionScheduled: Boolean(completionFn)
      };
    }

    // In Tampermonkey's sandbox the page's videojs/ed_complete may be invisible
    // from the isolated world. Prefer a short page-context bridge in that case.
    if (opts.useBridge && opts.jobid) {
      try {
        ['job', 'phase', 'via', 'duration', 'patched', 'completion', 'error', 'completion-error', 'warmup', 'warm-error'].forEach(name => {
          try { video.removeAttribute('data-hust-fast-' + name); } catch (_) { /* ignore */ }
        });
        const script = doc.createElement('script');
        script.setAttribute('data-hust-smartcourse-fast-bridge', '1');
        script.textContent = '(' + fastVideoPageBridge.toString() + ')(' +
          JSON.stringify(String(opts.jobid)) + ',' + JSON.stringify(Math.max(0, Number(opts.completeDelayMs) || 0)) + ');';
        const parent = doc.head || doc.documentElement || doc.body;
        if (parent) {
          parent.appendChild(script);
          try { parent.removeChild(script); } catch (_) { /* ignore */ }
        }
      } catch (_) { /* CSP or a closed page context: use the direct path below. */ }
      if (video.getAttribute('data-hust-fast-job') === String(opts.jobid)) {
        const phase = video.getAttribute('data-hust-fast-phase');
        const bridge = {
          kind: 'bridge', doc, win, jobid: String(opts.jobid),
          via: video.getAttribute('data-hust-fast-via') || '',
          duration: Number(video.getAttribute('data-hust-fast-duration')) || duration,
          patched: video.getAttribute('data-hust-fast-patched') === '1',
          completionScheduled: video.getAttribute('data-hust-fast-completion') === 'scheduled'
        };
        if (phase === 'triggered') return Object.assign({ ready: true, ok: true, bridge: true, patch: bridge }, bridge);
        if (phase === 'error') return { ready: true, ok: false, bridge: true, error: video.getAttribute('data-hust-fast-error') || '页面上下文触发失败' };
        return {
          ready: false, ok: false, phase: 'waiting', bridge: true,
          error: durationReady ? '等待页面播放器就绪' : '等待视频时长加载',
          warmupAttempted: video.getAttribute('data-hust-fast-warmup') === '1',
          warmupError: video.getAttribute('data-hust-fast-warm-error') || '',
          playerFound: Boolean(video.getAttribute('data-hust-fast-via')),
          videojsAvailable: Boolean(win && win.videojs)
        };
      }
    }

    // A page may expose video.js without a ready player yet, or an ordinary
    // <video> may still be loading metadata. Request one muted play to start
    // that load. Until duration is known, this branch never sends completion.
    if (!durationReady || (info.videojs && !player)) {
      let warmupAttempted = false;
      let warmupError = '';
      try { video.removeAttribute('data-hust-fast-warm-error'); } catch (_) { /* ignore */ }
      if (opts.allowWarmup !== false) {
        warmupAttempted = true;
        try {
          video.muted = true;
          const warming = typeof video.play === 'function' ? video.play() : null;
          if (warming && typeof warming.catch === 'function') {
            warming.catch(err => {
              warmupError = errorText(err);
              try { video.setAttribute('data-hust-fast-warm-error', warmupError); } catch (_) { /* ignore */ }
            });
          }
        } catch (err) {
          warmupError = errorText(err);
          try { video.setAttribute('data-hust-fast-warm-error', warmupError); } catch (_) { /* ignore */ }
        }
      } else {
        try { warmupError = video.getAttribute('data-hust-fast-warm-error') || ''; } catch (_) { /* ignore */ }
      }
      return {
        ready: false, ok: false, phase: 'waiting',
        error: durationReady ? 'video.js 播放器尚未就绪' : '等待视频时长加载',
        via: info.videojs ? 'videojs' : 'html5', warmupAttempted, warmupError,
        playerFound: false, videojsAvailable: Boolean(info.videojs)
      };
    }

    // HTML5 fallback for pages/versions where video.js itself is unavailable.
    try {
      video.muted = true;
      try { video.currentTime = duration; } catch (_) { /* dispatch ended below */ }
      let ended;
      try { ended = new win.Event('ended'); } catch (_) {
        ended = doc.createEvent('Event');
        ended.initEvent('ended', false, false);
      }
      video.dispatchEvent(ended);
    } catch (err) {
      return { ready: true, ok: false, via: 'html5', duration, patched: false, error: errorText(err) };
    }
    return { ready: true, ok: true, via: 'html5', duration, patched: false, patch: null, completionFn, completionScheduled: Boolean(completionFn) };
  }

  function getTaskElements(cardsDoc) {
    if (!cardsDoc) return [];
    let icons = [];
    try {
      icons = [...cardsDoc.querySelectorAll('.ans-job-icon')];
    } catch (_) {
      return [];
    }
    const seen = new Set();
    const tasks = [];
    for (const icon of icons) {
      const el = icon.closest('.ans-attach-ct') || icon.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      tasks.push(el);
    }
    return tasks;
  }

  function readTask(el) {
    const icon = el.matches && el.matches('.ans-job-icon') ? el : el.querySelector('.ans-job-icon');
    const iframe = el.querySelector('iframe');
    const jobid = cleanText(iframe && iframe.getAttribute('jobid'));
    const clazz = iframe ? String(iframe.className || '') + ' ' + String(iframe.getAttribute('class') || '') : '';
    const iconClass = icon ? String(icon.className || '') + ' ' + String(icon.getAttribute('class') || '') : '';
    let type = 'unsupported';
    if (jobid.startsWith('work-')) type = 'quiz';
    else if (/ans-insertvideo|job-video|videoContainer/i.test(clazz + ' ' + iconClass)) type = 'video';
    let finished = false;
    try {
      finished = Boolean(
        (el.classList && el.classList.contains('ans-job-finished')) ||
        (el.querySelector && el.querySelector('.ans-job-finished')) ||
        (icon && icon.classList && icon.classList.contains('ans-job-finished'))
      );
    } catch (_) { finished = false; }
    return {
      el,
      icon,
      iframe,
      jobid,
      type,
      finished
    };
  }

  function getTasks(cardsDoc) {
    return getTaskElements(cardsDoc).map(readTask);
  }

  function findTaskByJob(cardsDoc, jobid) {
    return getTasks(cardsDoc).find(task => task.jobid === jobid) || null;
  }

  function getOptionNativeValue(li) {
    const label = li.querySelector('.num_option_dx, .num_option');
    let value = '';
    if (label) {
      value = cleanText(label.getAttribute('data') || label.getAttribute('data-value') || label.getAttribute('aria-label'));
    }
    if (!value) value = cleanText(li.getAttribute('data') || li.getAttribute('aria-label'));
    return value;
  }

  function getOptionLetter(li, typeCode) {
    const value = getOptionNativeValue(li);
    // 判断题在页面上显示为 A（对）/ B（错），但超星 addChoice 写入隐藏字段的
    // 原生值是 true / false。对 AI 仍用可读的 A/B，对隐藏字段则比较原生值。
    if (typeCode === 3) {
      if (/^true$/i.test(value)) return 'A';
      if (/^false$/i.test(value)) return 'B';
    }
    const m = value.match(/^[A-Za-z]/);
    return m ? m[0].toUpperCase() : '';
  }

  function getOptionText(li, letter, typeLabel) {
    const textRoot = li.querySelector('a.after, a.afterX, .optionText, .after');
    let text = '';
    if (textRoot) {
      const clone = textRoot.cloneNode(true);
      for (const junk of clone.querySelectorAll('.num_option_dx, .num_option, .check_answer, .check_answer_dx, i, em')) {
        // Numbering/icon nodes are not option text. Keep ordinary answer text intact.
        if (junk.matches('.num_option_dx, .num_option, .check_answer, .check_answer_dx')) junk.remove();
      }
      text = cleanText(clone.textContent);
    }
    if (!text) {
      const aria = cleanText(li.getAttribute('aria-label'));
      text = aria.replace(new RegExp('^' + letter + '[\\s.、:：]*'), '');
    }
    // Some templates prefix the text with "A. ". Remove only that exact prefix.
    text = text.replace(new RegExp('^' + letter + '[\\s.、:：]+'), '');
    return cleanText(text) || ('选项 ' + letter);
  }

  function optionSelected(li) {
    if (li.getAttribute('aria-checked') === 'true' || li.getAttribute('aria-selected') === 'true') return true;
    if (li.classList && (li.classList.contains('check_answer') || li.classList.contains('check_answer_dx'))) return true;
    return Boolean(li.querySelector('.num_option.check_answer, .num_option_dx.check_answer_dx, .num_option.check_answer_dx, .num_option_dx.check_answer'));
  }

  function currentSelected(q) {
    return q.options.filter(o => optionSelected(o.el)).map(o => o.letter).sort();
  }

  // font-cxsecret 会把题目文字替换成只有对应字形才看得懂的乱码。本脚本不内置
  // 字形映射表；检测到加密字体实际生效时，宁可停下，也不把乱码交给模型猜测后提交。
  function hasEncryptedQuestionFont(doc) {
    try {
      const targets = [...doc.querySelectorAll('.TiMu .font-cxsecret, .TiMu [class*="cxsecret"]')];
      if (!targets.length) return false;
      const view = doc.defaultView;
      for (const target of targets) {
        const family = view && typeof view.getComputedStyle === 'function'
          ? view.getComputedStyle(target).fontFamily || '' : '';
        if (/cxsecret/i.test(family)) return true;
      }
      const styles = [...doc.querySelectorAll('style')].map(el => el.textContent || '').join('\n');
      return /@font-face\s*\{[^}]*cxsecret[^}]*\}/i.test(styles) && /data:[^;]*font|base64,/i.test(styles);
    } catch (_) {
      return false;
    }
  }

  function extractQuestions(doc) {
    if (!doc) throw new QuizFormatError('尚未找到答题页面。', 'QUIZ_NOT_LOADED');
    let questionEls = [];
    try {
      questionEls = [...doc.querySelectorAll('.TiMu')];
    } catch (_) {
      throw new QuizFormatError('无法读取答题页面。', 'QUIZ_NOT_LOADED');
    }
    if (!questionEls.length) throw new QuizFormatError('当前答题页中没有发现题目。', 'QUIZ_NOT_LOADED');
    if (hasEncryptedQuestionFont(doc)) {
      throw new QuizFormatError('检测到题目使用了 font-cxsecret 加密字体。本脚本尚未支持字形还原，为避免把乱码交给 AI 后误提交，已停止；未填答、未提交。', 'QUIZ_ENCRYPTED_FONT');
    }
    const questions = [];
    const ids = new Set();
    const editorIds = new Set();
    for (let index = 0; index < questionEls.length; index++) {
      const el = questionEls[index];
      const optionEls = [...el.querySelectorAll('li[qid]')];
      const typeInput = el.querySelector('input[id^="answertype"]');
      const qid = cleanText(typeInput && typeInput.id
        ? typeInput.id.replace(/^answertype/, '')
        : (optionEls[0] ? optionEls[0].getAttribute('qid') : ''));
      if (!qid || ids.has(qid)) throw new QuizFormatError('第 ' + (index + 1) + ' 题的题目 ID 缺失或重复。', 'QUIZ_FORMAT');
      ids.add(qid);
      const titleEl = el.querySelector('.fontLabel') || el.querySelector('.Zy_TItle');
      const rawTitle = cleanText(titleEl ? titleEl.textContent : '');
      const tm = rawTitle.match(/^【([^】]{1,20})】/);
      const stem = rawTitle
        .replace(/^【[^】]{1,20}】\s*/, '')
        .replace(/\s*[（(]\s*\d+(?:\.\d+)?\s*分\s*[）)]\s*$/, '')
        .trim() || ('第 ' + (index + 1) + ' 题');
      if (!typeInput) throw new QuizFormatError('第 ' + (index + 1) + ' 题缺少平台题型字段。', 'QUIZ_FORMAT');
      const typeCode = Number(typeInput.value);
      let typeLabel = typeCode === 0 ? '单选题' : typeCode === 1 ? '多选题' : typeCode === 3 ? '判断题' : (typeCode === 2 ? '填空题' : ('题型' + typeCode));
      if (tm && tm[1]) typeLabel = tm[1];
      if (typeCode === 2) {
        const blankEls = [...el.querySelectorAll('.blankItemDiv')];
        if (!blankEls.length) throw new QuizFormatError('第 ' + (index + 1) + ' 题是填空题，但没有找到可填写的空位。', 'QUIZ_FORMAT');
        const blanks = blankEls.map((blankEl, blankIndex) => {
          const field = blankEl.querySelector('textarea[id^="answerEditor"]') || blankEl.querySelector('textarea');
          if (!field || !field.id) throw new QuizFormatError('第 ' + (index + 1) + ' 题第 ' + (blankIndex + 1) + ' 空缺少富文本编辑器。', 'QUIZ_FORMAT');
          if (editorIds.has(field.id)) throw new QuizFormatError('第 ' + (index + 1) + ' 题第 ' + (blankIndex + 1) + ' 空的编辑器 ID 重复：' + field.id, 'QUIZ_FORMAT');
          editorIds.add(field.id);
          const labelEl = blankEl.querySelector('.tiankong');
          const label = cleanText(labelEl ? labelEl.textContent : '').replace(/[：:]\s*$/, '') || ('第' + (blankIndex + 1) + '空');
          return { index: blankIndex, label, editorId: field.id, textarea: field };
        });
        const blankKey = blanks.map(b => b.editorId + '@' + b.label).join('|');
        const fillStem = stem + '\u0000' + blanks.map(b => b.label).join('|') + '\u0000' + typeCode;
        let fillHash = 2166136261;
        for (let i = 0; i < fillStem.length; i++) {
          fillHash ^= fillStem.charCodeAt(i);
          fillHash = Math.imul(fillHash, 16777619);
        }
        questions.push({
          index, qid, typeCode, typeLabel, kind: 'fill', stem, blanks,
          answerInput: null, typeInput, signature: qid + '|' + fillHash.toString(16) + '|' + blankKey
        });
        continue;
      }
      if (!optionEls.length) throw new QuizFormatError('第 ' + (index + 1) + ' 题没有可识别的选项。', 'QUIZ_FORMAT');
      const answerInput = el.querySelector('input[id="answer' + qid + '"]') || doc.getElementById('answer' + qid);
      if (!answerInput) throw new QuizFormatError('第 ' + (index + 1) + ' 题缺少平台答案字段。', 'QUIZ_FORMAT');
      let kind = 'unsupported';
      if (typeCode === 0 || typeCode === 3) kind = 'single';
      else if (typeCode === 1) kind = 'multi';
      const options = [];
      const letters = new Set();
      for (const li of optionEls) {
        if (cleanText(li.getAttribute('qid')) !== qid) continue;
        const attrs = [li.getAttribute('onclick') || '', li.getAttribute('onmouseover') || ''].join('\n');
        const liKind = /addMultipleChoice\s*\(/.test(attrs) ? 'multi' : (/addChoice\s*\(/.test(attrs) ? 'single' : 'unsupported');
        // The hidden answer type and every option's native handler must agree.
        // A mismatch is treated as an unsupported interaction instead of guessing how to fill it.
        if (kind !== 'unsupported' && liKind !== kind) kind = 'unsupported';
        const letter = getOptionLetter(li, typeCode);
        if (!letter || letters.has(letter)) throw new QuizFormatError('第 ' + (index + 1) + ' 题的选项字母缺失或重复。', 'QUIZ_FORMAT');
        letters.add(letter);
        options.push({ letter, text: getOptionText(li, letter, typeLabel), nativeValue: getOptionNativeValue(li), el: li });
      }
      const lettersKey = options.map(o => o.letter).sort().join('');
      const stemForId = stem + '\u0000' + options.map(o => o.letter + ':' + o.text).join('\u0001') + '\u0000' + typeCode;
      let hash = 2166136261;
      for (let i = 0; i < stemForId.length; i++) {
        hash ^= stemForId.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      questions.push({
        index,
        qid,
        typeCode,
        typeLabel,
        kind,
        stem,
        options,
        answerInput,
        typeInput,
        signature: qid + '|' + hash.toString(16) + '|' + lettersKey
      });
    }
    return questions;
  }

  function normalizeAnswerString(value) {
    return String(value == null ? '' : value).toUpperCase().replace(/[^A-Z]/g, '').split('').sort().join('');
  }

  function normalizeOptionValue(value, typeCode) {
    const raw = String(value == null ? '' : value).trim();
    // 不能把判断题的 false 当字母串处理：去掉非字母再排序会变成 AEFLS。
    return typeCode === 3 ? raw.toUpperCase() : normalizeAnswerString(raw);
  }

  function inspectChoiceAnswer(q, wanted) {
    const expected = wanted.slice().sort();
    const actual = currentSelected(q);
    const domOk = actual.length === expected.length && actual.every((v, i) => v === expected[i]);
    const picked = new Set(wanted);
    const expectedHidden = q.options
      .filter(option => picked.has(option.letter))
      .map(option => String(option.nativeValue == null ? '' : option.nativeValue).trim())
      .sort((a, b) => normalizeOptionValue(a, q.typeCode).localeCompare(normalizeOptionValue(b, q.typeCode)))
      .join('');
    const hiddenRaw = String(q.answerInput.value == null ? '' : q.answerInput.value).trim();
    const hiddenOk = Boolean(expectedHidden) &&
      normalizeOptionValue(hiddenRaw, q.typeCode) === normalizeOptionValue(expectedHidden, q.typeCode);
    return { ok: domOk && hiddenOk, actual, expected, domOk, hiddenRaw, expectedHidden, hiddenOk };
  }

  function fillHtmlFromText(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
      .replace(/\r?\n/g, '<br>');
  }

  function fillComparableText(doc, value) {
    const holder = doc.createElement('div');
    holder.innerHTML = String(value == null ? '' : value);
    for (const node of [...holder.querySelectorAll('script,style')]) node.remove();
    return String(holder.textContent || '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, '');
  }

  function getFillEditor(doc, blank) {
    const win = pageWindowOf(doc);
    const UE = win && win.UE;
    if (!UE || typeof UE.getEditor !== 'function') return null;
    let editor;
    try {
      // UEditor keeps its instances private; getEditor(id) returns the one initialized by the platform.
      editor = UE.getEditor(blank.editorId);
    } catch (_) {
      return null;
    }
    if (!editor || !editor.isReady || typeof editor.getContent !== 'function' || typeof editor.setContent !== 'function') return null;
    return editor;
  }

  function waitForFillEditor(doc, q, blank, timeoutMs) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        const editor = getFillEditor(doc, blank);
        if (editor) {
          resolve(editor);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          reject(new UserFacingError('第 ' + (q.index + 1) + ' 题第 ' + (blank.index + 1) + ' 空的富文本编辑器尚未就绪，未提交。', 'QUIZ_FILL', {
            phase: 'wait-editor', qid: q.qid, questionIndex: q.index, blankIndex: blank.index, editorId: blank.editorId
          }));
          return;
        }
        setTimeout(check, 50);
      };
      check();
    });
  }

  function validateFillAnswer(q, wanted) {
    if (!Array.isArray(wanted) || wanted.length !== q.blanks.length) {
      throw new QuizFormatError('第 ' + (q.index + 1) + ' 题填空题应有 ' + q.blanks.length + ' 个答案，已停止作答。', 'QUIZ_FORMAT');
    }
    return wanted.map((value, blankIndex) => {
      if (typeof value !== 'string' || !value.trim()) {
        throw new QuizFormatError('第 ' + (q.index + 1) + ' 题第 ' + (blankIndex + 1) + ' 空的答案缺失或为空，已停止作答。', 'QUIZ_FORMAT');
      }
      return value.trim();
    });
  }

  function fillError(q, blank, phase, message, actual) {
    const excerpt = cleanText(String(actual == null ? '' : actual)).slice(0, 60);
    return new UserFacingError('第 ' + (q.index + 1) + ' 题第 ' + (blank.index + 1) + ' 空' + message +
      (excerpt ? '（实际读到“' + excerpt + '”）' : '') + '，已停止提交。', 'QUIZ_FILL', {
      phase, qid: q.qid, questionIndex: q.index, blankIndex: blank.index, editorId: blank.editorId
    });
  }

  function verifyFillAnswers(doc, q, wanted) {
    const expected = validateFillAnswer(q, wanted);
    for (let blankIndex = 0; blankIndex < q.blanks.length; blankIndex++) {
      const blank = q.blanks[blankIndex];
      const editor = getFillEditor(doc, blank);
      if (!editor) throw fillError(q, blank, 'verify-editor', '的富文本编辑器在回读时不可用');
      let raw;
      try {
        raw = editor.getContent();
      } catch (err) {
        throw fillError(q, blank, 'verify-content', '回读失败：' + (err && err.message ? err.message : '未知错误'));
      }
      const actual = fillComparableText(doc, raw);
      const target = fillComparableText(doc, expected[blankIndex]);
      if (!actual || actual !== target) throw fillError(q, blank, 'verify-content', '的编辑器回读与 AI 答案不一致', raw);
      const textarea = blank.textarea && blank.textarea.isConnected ? blank.textarea : doc.getElementById(blank.editorId);
      if (!textarea || typeof textarea.value !== 'string') throw fillError(q, blank, 'verify-textarea', '缺少提交用的文本框');
      if (fillComparableText(doc, textarea.value) !== target) {
        throw fillError(q, blank, 'verify-textarea', '的提交文本框内容与编辑器不一致', textarea.value);
      }
    }
  }

  async function fillBlankQuestions(doc, questions, answerMap) {
    for (const q of questions) {
      if (q.kind !== 'fill') continue;
      const wanted = validateFillAnswer(q, answerMap.get(q.qid));
      for (let blankIndex = 0; blankIndex < q.blanks.length; blankIndex++) {
        const blank = q.blanks[blankIndex];
        const editor = await waitForFillEditor(doc, q, blank, 5000);
        try {
          editor.setContent(fillHtmlFromText(wanted[blankIndex]));
          // The platform serializes the original textarea. UEditor normally auto-syncs it; make the
          // public sync explicit and verify that value too, because native validation reads the editor.
          if (typeof editor.sync === 'function') {
            try { editor.sync(); } catch (_) { /* Verified and synchronized below. */ }
          }
          const raw = editor.getContent();
          const actual = fillComparableText(doc, raw);
          const target = fillComparableText(doc, wanted[blankIndex]);
          if (!actual || actual !== target) throw fillError(q, blank, 'write-content', '写入后回读与 AI 答案不一致', raw);
          const textarea = blank.textarea || doc.getElementById(blank.editorId);
          if (!textarea || typeof textarea.value !== 'string') throw fillError(q, blank, 'write-textarea', '缺少提交用的文本框');
          textarea.value = raw;
          if (fillComparableText(doc, textarea.value) !== target) throw fillError(q, blank, 'write-textarea', '同步到提交文本框后校验未通过', textarea.value);
        } catch (err) {
          if (err instanceof UserFacingError) throw err;
          throw fillError(q, blank, 'write-content', '写入富文本编辑器时出错：' + (err && err.message ? err.message : '未知错误'));
        }
      }
    }
  }

  function applyAnswers(doc, questions, answerMap) {
    if (questions.some(q => q.kind === 'unsupported')) {
      throw new QuizFormatError('包含暂不支持的题型，已停止作答。', 'QUIZ_FORMAT');
    }
    for (const q of questions) {
      if (q.kind === 'fill') validateFillAnswer(q, answerMap.get(q.qid));
    }
    for (const q of questions) {
      if (q.kind === 'fill') continue;
      const wanted = answerMap.get(q.qid);
      if (!Array.isArray(wanted) || !wanted.length) {
        throw new QuizFormatError('第 ' + (q.index + 1) + ' 题缺少可填写的答案。', 'QUIZ_FORMAT');
      }
      const wantSet = new Set(wanted);
      for (const option of q.options) {
        const shouldSelect = wantSet.has(option.letter);
        const isSelected = optionSelected(option.el);
        if (shouldSelect !== isSelected) {
          try {
            option.el.click();
          } catch (_) {
            throw new UserFacingError('第 ' + (q.index + 1) + ' 题无法触发平台选项点击，请刷新后重试。', 'QUIZ_FILL');
          }
        }
      }
      const checked = inspectChoiceAnswer(q, wanted);
      if (!checked.ok) {
        throw new UserFacingError(
          '第 ' + (q.index + 1) + ' 题填答校验未通过（页面答案为“' + (checked.hiddenRaw || '空') +
          '”，期望“' + (checked.expectedHidden || '空') + '”），已停止提交。',
          'QUIZ_FILL',
          {
            phase: 'verify-choice', qid: q.qid, questionIndex: q.index, typeCode: q.typeCode,
            selected: checked.actual, expected: checked.expected,
            hiddenRaw: checked.hiddenRaw.slice(0, 120), expectedHidden: checked.expectedHidden.slice(0, 120),
            domOk: checked.domOk, hiddenOk: checked.hiddenOk
          }
        );
      }
    }
    if (questions.some(q => q.kind === 'fill')) return fillBlankQuestions(doc, questions, answerMap);
  }

  function getFormSignature(questions) {
    return questions.map(q => q.signature).join('\u0002');
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      let node = el;
      while (node && node.nodeType === 1) {
        if (node.hidden) return false;
        if (node.style && (node.style.display === 'none' || node.style.visibility === 'hidden')) return false;
        if (win && win.getComputedStyle) {
          const cs = win.getComputedStyle(node);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        }
        node = node.parentElement;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function detectHumanCheck(docs) {
    for (const doc of docs) {
      try {
        for (const sel of ['#verifyCodeWin', '#inputCode', '#freezePage2']) {
          const el = doc.querySelector(sel);
          if (isElementVisible(el)) return '平台要求输入验证码或进行安全验证';
        }
        const modals = doc.querySelectorAll('.vjs-modal-dialog, .maskDiv.modal, [role="dialog"]');
        for (const el of modals) {
          if (!isElementVisible(el)) continue;
          const txt = cleanText(el.textContent);
          if (/验证码|人脸识别|拍照签到|请完成验证/.test(txt) && !/提交/.test(txt)) {
            return '平台要求人工验证（验证码/人脸识别等）';
          }
        }
      } catch (_) {
        // Continue scanning other documents.
      }
    }
    return '';
  }

  // ---------- Browser storage / network adapter ----------

  function readGmValue(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        const value = GM_getValue(key, undefined);
        return value === undefined ? fallback : value;
      }
    } catch (_) { /* fall through */ }
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function writeGmValue(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return;
      }
    } catch (_) { /* fall through */ }
    try { localStorage.setItem(key, value); } catch (_) { /* ignore */ }
  }

  function buildChatRequestBody(cfg, messages) {
    const body = {
      model: cfg.model,
      messages,
      max_tokens: cfg.maxTokens,
      stream: false
    };
    if (cfg.webSearch === true) {
      // The official API enables thinking by default. Our repair turn only sends
      // the final JSON back (never tool_calls), so disable thinking explicitly.
      body.thinking = { type: 'disabled' };
      body.tools = [{ type: 'deepseek_web_search' }];
    } else {
      body.temperature = 0;
    }
    return body;
  }

  function extractSearchUsage(payload) {
    const result = { searchRequests: 0, fetchRequests: 0, imageSearchRequests: 0 };
    try {
      const usage = payload && payload.usage && payload.usage.server_tool_use;
      const count = value => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      };
      result.searchRequests = count(usage && usage.tool_search);
      result.fetchRequests = count(usage && usage.tool_fetch);
      result.imageSearchRequests = count(usage && usage.tool_image_search);
    } catch (_) { /* optional search statistics must never break an answer */ }
    return result;
  }

  function normalizeRequestReply(value) {
    if (typeof value === 'string') return { content: value, meta: {} };
    if (value && typeof value.content === 'string' && value.meta && typeof value.meta === 'object') {
      return { content: value.content, meta: value.meta };
    }
    throw new UserFacingError('AI 请求适配器返回了无法识别的结果。', 'API_RESPONSE');
  }

  function browserRequest(cfg, messages) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      let endpointInfo = {};
      try {
        const endpoint = new URL(cfg.endpoint);
        endpointInfo = { endpointHost: endpoint.hostname, endpointPath: endpoint.pathname };
      } catch (_) { /* normalizeConfig already validates this */ }
      const baseDetails = Object.assign({
        model: cfg.model,
        webSearch: cfg.webSearch === true,
        requestTimeoutMs: cfg.requestTimeoutMs,
        messageCount: messages.length,
        elapsedMs: 0
      }, endpointInfo);
      const responseDetails = response => {
        const result = {};
        try {
          result.httpStatus = Number(response && response.status) || 0;
          if (response && response.statusText) result.httpStatusText = cleanText(response.statusText).slice(0, 80);
          const text = String(response && response.responseText || '');
          result.responseChars = text.length;
          const headers = String(response && response.responseHeaders || '');
          const type = headers.match(/^content-type:\s*([^\r\n]+)/im);
          if (type) result.contentType = cleanText(type[1]).slice(0, 120);
          const requestId = headers.match(/^(?:x-request-id|x-ds-trace-id|x-trace-id|cf-ray):\s*([^\r\n]+)/im);
          if (requestId) result.requestId = cleanText(requestId[1]).slice(0, 120);
          result.elapsedMs = Date.now() - startedAt;
        } catch (_) { /* diagnostics must not mask the real request error */ }
        return result;
      };
      const failure = (message, code, extra) => {
        const err = new UserFacingError(message, code);
        err.details = Object.assign({}, baseDetails, { elapsedMs: Date.now() - startedAt }, extra || {});
        return err;
      };
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(failure('当前脚本环境不支持 GM_xmlhttpRequest，请在油猴/Tampermonkey 中运行并重新授权。', 'NETWORK', { stage: 'adapter' }));
        return;
      }
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      const body = JSON.stringify(buildChatRequestBody(cfg, messages));
      baseDetails.requestChars = body.length;
      let finished = false;
      const finish = (fn, value) => {
        if (finished) return;
        finished = true;
        fn(value);
      };
      try {
        GM_xmlhttpRequest({
          method: 'POST',
          url: cfg.endpoint,
          headers,
          data: body,
          timeout: cfg.requestTimeoutMs,
          onload: response => {
            let payload = null;
            try { payload = JSON.parse(response.responseText); } catch (_) { /* handled below */ }
            const status = Number(response.status);
            const meta = responseDetails(response);
            if (status < 200 || status >= 300) {
              let detail = payload && payload.error && (payload.error.message || payload.error.code);
              if (!detail) detail = status === 401 ? 'API Key 无效或未授权' : status === 402 ? 'API 账户余额不足' :
                status === 404 ? '接口地址或模型不存在' : status === 429 ? '请求过于频繁或额度受限' : 'HTTP ' + status;
              const label = payload && payload.error ? 'AI 接口错误' : 'AI 接口请求失败';
              finish(reject, failure(label + '（' + status + '）：' + cleanText(detail).slice(0, 260), 'API_HTTP', Object.assign({
                stage: 'http', errorType: payload && payload.error && payload.error.type, errorCode: payload && payload.error && payload.error.code,
                responsePreview: String(response.responseText || '').slice(0, 500)
              }, meta)));
              return;
            }
            if (!payload) {
              finish(reject, failure('AI 接口返回了无法解析的内容，请检查 API 地址是否为兼容的 Chat Completions 接口。', 'API_PARSE', Object.assign({
                stage: 'parse', responsePreview: String(response.responseText || '').slice(0, 500)
              }, meta)));
              return;
            }
            if (payload.error) {
              finish(reject, failure('AI 接口错误：' + cleanText(payload.error.message || payload.error.code || '未知错误').slice(0, 260), 'API_ERROR', Object.assign({
                stage: 'api_error', errorType: payload.error.type, errorCode: payload.error.code
              }, meta)));
              return;
            }
            let content = payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
            if (Array.isArray(content)) content = content.map(part => part && (part.text || part.content || '')).join('');
            if (typeof content !== 'string' || !content.trim()) {
              finish(reject, failure('AI 接口没有返回回答内容。', 'API_EMPTY', Object.assign({
                stage: 'empty_content', finishReason: payload.choices && payload.choices[0] && payload.choices[0].finish_reason,
                gatewayModel: payload.model, usage: payload.usage
              }, meta)));
              return;
            }
            const message = payload.choices[0].message;
            const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : {};
            const serverToolCalls = Array.isArray(message.server_tool_calls) ? message.server_tool_calls.length : 0;
            const answerMeta = Object.assign({
              gatewayModel: cleanText(payload.model).slice(0, 120),
              finishReason: cleanText(payload.choices[0].finish_reason).slice(0, 80),
              promptTokens: Number(usage.prompt_tokens) || 0,
              completionTokens: Number(usage.completion_tokens) || 0,
              reasoningChars: typeof message.reasoning_content === 'string' ? message.reasoning_content.length : 0,
              annotationCount: Array.isArray(message.annotations) ? message.annotations.length : 0,
              serverToolCallCount: serverToolCalls
            }, extractSearchUsage(payload));
            finish(resolve, { content, meta: Object.assign({}, meta, answerMeta) });
          },
          onerror: response => finish(reject, failure('无法连接 AI 接口，请检查网络、API 地址与油猴的跨域授权。', 'NETWORK', {
            stage: 'network_error', httpStatus: Number(response && response.status) || 0,
            networkError: cleanText(response && (response.error || response.statusText) || '').slice(0, 260)
          })),
          ontimeout: () => finish(reject, failure('AI 接口请求超时，已暂停。请检查网络后继续。', 'TIMEOUT', {
            stage: 'request_timeout', timeoutMs: cfg.requestTimeoutMs
          }))
        });
      } catch (err) {
        finish(reject, failure('无法发起 AI 请求：' + cleanText(err && err.message), 'NETWORK', { stage: 'request_dispatch' }));
      }
    });
  }

  // ---------- Automation engine ----------

  class AutoStudyEngine {
    constructor(env) {
      this.env = env;
      this.now = env.now || (() => Date.now());
      let loadedCfg;
      try { loadedCfg = JSON.parse(env.getValue(CONFIG_KEY, '{}')); } catch (_) { loadedCfg = {}; }
      try { this.cfg = normalizeConfig(loadedCfg || {}); }
      catch (_) { this.cfg = normalizeConfig(DEFAULT_CONFIG); }
      this.diagnostics = this.loadDiagnostics();
      this.diagSession = this.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      this.ledger = this.loadLedger();
      this.running = false;
      this.phase = 'idle';
      this.status = '就绪：填写并保存 API 设置，然后开始自动学习。';
      this.detail = '';
      this.logs = [];
      this.busyJobId = null;
      this.runToken = 0;
      this.timer = null;
      this.tickBusy = false;
      this.listener = null;
      this.lastEmitAt = 0;
      this.answerCache = new Map();
      this.hookedWindows = new Set();
      this.failedPlayJobs = new Set();
      this.videoRates = new Map();
      this.lastAlert = null;
      this.advanceSignature = '';
      this.advanceAttempts = 0;
      this.advancingUntil = 0;
      this.emptySince = 0;
      this.planSignature = '';
      this.videoPercent = new Map();
      this.fastVideoJobs = new Map();
      // A newly opened chapter can take longer than the first one to load its
      // media metadata. Keep the wait bounded, but allow a cold network fetch.
      this.fastVideoLoadWaitMs = 45000;
      this.fastVideoConfirmWaitMs = 10000;
      this.fastVideoCompleteDelayMs = 1000;
      this.scheduleFastTimer = env.setTimeout || ((fn, ms) => setTimeout(fn, ms));
      this.cancelFastTimer = env.clearTimeout || (id => clearTimeout(id));
      this.phaseBeforeWorker = '';
      this.shouldResume = false;
      try { this.shouldResume = this.env.getValue(RESUME_KEY, '0') === '1'; } catch (_) { /* ignore */ }
      this.log('脚本已加载（v' + VERSION + '），等待开始。');
    }

    loadLedger() {
      let raw;
      try { raw = this.env.getValue(LEDGER_KEY, '{}'); } catch (_) { raw = '{}'; }
      try {
        if (typeof raw === 'string') raw = JSON.parse(raw || '{}');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        return raw;
      } catch (_) {
        return {};
      }
    }

    saveLedger() {
      try { this.env.setValue(LEDGER_KEY, JSON.stringify(this.ledger)); } catch (_) { /* non-fatal */ }
    }

    loadDiagnostics() {
      let raw;
      try { raw = this.env.getValue(DIAGNOSTICS_KEY, '[]'); } catch (_) { return []; }
      try {
        if (typeof raw === 'string') raw = JSON.parse(raw || '[]');
        if (!Array.isArray(raw)) return [];
        return raw.filter(item => item && typeof item === 'object' && !Array.isArray(item)).slice(-DIAGNOSTICS_MAX_ENTRIES);
      } catch (_) {
        return [];
      }
    }

    saveDiagnostics() {
      try {
        this.env.setValue(DIAGNOSTICS_KEY, JSON.stringify(this.diagnostics));
        return true;
      } catch (_) {
        return false;
      }
    }

    recordDiagnostic(level, code, message, data, jobid) {
      try {
        const now = this.now();
        const entry = {
          at: now,
          session: this.diagSession,
          phase: cleanText(this.phase || 'unknown'),
          jobid: cleanText(jobid != null ? jobid : this.busyJobId || ''),
          level: cleanText(level || 'info').toLowerCase().slice(0, 20),
          code: cleanText(code || 'LOG').toUpperCase().slice(0, 80),
          message: cleanText(redactDiagnosticText(message || '')).slice(0, 1200)
        };
        const safe = safeDiagnosticData(data);
        if (safe != null) entry.data = safe;
        this.diagnostics.push(entry);
        let serialized = JSON.stringify(this.diagnostics);
        while (this.diagnostics.length > 1 && (this.diagnostics.length > DIAGNOSTICS_MAX_ENTRIES || serialized.length > DIAGNOSTICS_MAX_CHARS)) {
          this.diagnostics.shift();
          serialized = JSON.stringify(this.diagnostics);
        }
        this.saveDiagnostics();
      } catch (_) { /* diagnostics must never interfere with study automation */ }
    }

    diag(level, code, message, data) {
      this.recordDiagnostic(level, code, message, data);
    }

    clearDiagnostics() {
      this.diagnostics = [];
      this.saveDiagnostics();
      this.emit(true);
    }

    exportDiagnostics() {
      let timeZone = 'local';
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'; } catch (_) { /* keep fallback */ }
      return formatDiagnosticLog(this.diagnostics, {
        version: VERSION,
        exportedAt: this.now(),
        timeZone,
        status: this.status,
        phase: this.phase,
        running: this.running,
        jobid: this.busyJobId || ''
      });
    }

    onChange(fn) { this.listener = fn; }
    emit(force) {
      if (!this.listener) return;
      const now = this.now();
      if (!force && now - this.lastEmitAt < 150) return;
      this.lastEmitAt = now;
      try { this.listener(this.snapshot()); } catch (_) { /* UI errors must not stop automation */ }
    }

    snapshot() {
      return {
        running: this.running,
        phase: this.phase,
        status: this.status,
        detail: this.detail,
        logs: this.logs.slice(),
        diagnosticCount: this.diagnostics.length,
        config: publicConfig(this.cfg)
      };
    }

    log(text, meta) {
      const message = cleanText(text);
      if (!message) return;
      const now = this.now();
      if (this.logs.length && this.logs[this.logs.length - 1].text === message && now - this.logs[this.logs.length - 1].at < 4000) return;
      this.logs.push({ at: now, text: message });
      if (this.logs.length > 30) this.logs.splice(0, this.logs.length - 30);
      const details = meta || {};
      this.recordDiagnostic(details.level || 'info', details.code || 'LOG', message, details.data, details.jobid);
    }

    setPhase(phase, status, detail) {
      this.phase = phase;
      if (status != null) this.status = status;
      if (detail != null) this.detail = detail;
      this.emit(false);
    }

    updateConfig(input) {
      const wasFastVideo = this.cfg.fastVideo;
      const patch = Object.assign({}, input || {});
      if (!Object.prototype.hasOwnProperty.call(patch, 'webSearch')) {
        // Keep programmatic/legacy partial updates working. The panel always
        // submits an explicit boolean, so an invalid user choice still errors.
        const candidateEndpoint = patch.endpoint == null ? this.cfg.endpoint : patch.endpoint;
        const candidateModel = patch.model == null ? this.cfg.model : patch.model;
        if (!isDeepSeekOfficialEndpoint(candidateEndpoint) || cleanText(candidateModel) !== 'deepseek-flash') patch.webSearch = false;
      }
      const next = normalizeConfig(Object.assign({}, this.cfg, patch));
      this.cfg = next;
      if (wasFastVideo && !next.fastVideo) this.restoreFastVideos(true);
      this.env.setValue(CONFIG_KEY, JSON.stringify(Object.assign({}, next)));
      this.log('设置已保存。', {
        code: 'SETTINGS_SAVED',
        data: {
          model: next.model, webSearch: next.webSearch === true, rate: next.rate, mute: next.mute, fastVideo: next.fastVideo, maxTokens: next.maxTokens,
          answerAttempts: next.answerAttempts, quizLoadTimeoutMs: next.quizLoadTimeoutMs,
          submitTimeoutMs: next.submitTimeoutMs, outcomeTimeoutMs: next.outcomeTimeoutMs,
          requestTimeoutMs: next.requestTimeoutMs, hasApiKey: Boolean(next.apiKey)
        }
      });
      this.emit(true);
      return publicConfig(next);
    }

    hasApiKey() { return Boolean(this.cfg.apiKey); }

    setResumeIntent(enabled) {
      this.shouldResume = Boolean(enabled);
      try { this.env.setValue(RESUME_KEY, enabled ? '1' : '0'); } catch (_) { /* ignore */ }
    }

    // Called after a same-tab page navigation. A deliberate pause/error clears the intent.
    resumeAfterNavigation() {
      if (!this.shouldResume || this.running) return false;
      this.log('检测到上次学习仍在进行，页面刷新后自动继续。');
      return this.start();
    }

    topDocument() { return this.env.getTopDocument(); }
    topWindow() { return this.env.getTopWindow(); }

    cardsDocument() {
      const top = this.topDocument();
      if (!top) return null;
      let idoc = null;
      try {
        const frame = top.getElementById('iframe');
        idoc = safeFrameDocument(frame);
      } catch (_) {
        idoc = null;
      }
      return idoc || this.env.getCardsDocument && this.env.getCardsDocument() || null;
    }

    courseId(topDoc, cardsDoc) {
      try {
        const fromTop = topDoc && (topDoc.getElementById('curCourseId') || topDoc.getElementById('courseId'));
        if (fromTop && cleanText(fromTop.value)) return cleanText(fromTop.value).slice(0, 100);
        const fromCards = cardsDoc && cardsDoc.getElementById('courseId');
        if (fromCards && cleanText(fromCards.value)) return cleanText(fromCards.value).slice(0, 100);
        const loc = this.env.getLocation();
        const fromUrl = loc && new URL(loc.href).searchParams.get('courseId');
        if (fromUrl) return cleanText(fromUrl).slice(0, 100);
      } catch (_) { /* fall through */ }
      return 'course';
    }

    ledgerKeyFor(jobid, topDoc, cardsDoc) {
      return this.courseId(topDoc, cardsDoc) + ':' + jobid;
    }

    markLedger(key, patch) {
      this.ledger[key] = Object.assign({}, this.ledger[key] || {}, patch || {});
      this.saveLedger();
    }

    hookWindow(win) {
      if (!win || this.hookedWindows.has(win)) return;
      try {
        let raw = win;
        if (typeof unsafeWindow !== 'undefined' && win === this.topWindow()) raw = unsafeWindow;
        if (raw.wrappedJSObject) raw = raw.wrappedJSObject;
        this.hookedWindows.add(win);
        this.hookedWindows.add(raw);
        const original = raw.alert;
        if (typeof original !== 'function') return;
        const self = this;
        raw.alert = function (message) {
          self.lastAlert = { text: cleanText(message), at: self.now() };
          if (self.running) {
            const jobid = self.busyJobId || '';
            let snapshot = null;
            try { if (jobid) snapshot = self.collectQuizDiagnostics(jobid); } catch (_) { snapshot = null; }
            self.pause('平台弹窗：' + (self.lastAlert.text || '（无内容）') , 'blocked', {
              level: 'error', code: 'NATIVE_ALERT', jobid, data: { alert: self.lastAlert, snapshot }
            });
          }
        };
      } catch (_) { /* Some sandboxes do not permit wrapping page.alert; timers still bound submissions. */ }
    }

    hookBridge(api) {
      const self = this;
      api.hustAutoBridge = {
        onNativeAlert(message) { self.lastAlert = { text: cleanText(message), at: self.now() }; }
      };
      try { writeGmValue('hust-smartcourse-auto.bridge', '1'); } catch (_) { /* ignore */ }
    }

    clearTimer() {
      if (this.timer != null) {
        this.env.clearInterval(this.timer);
        this.timer = null;
      }
    }

    start() {
      if (this.running) return true;
      if (!isTargetLocation(this.env.getLocation())) {
        this.phase = 'error';
        this.status = '当前页面不是指定的 HUST SmartCourse 课程学习页，脚本未启动。';
        this.emit(true);
        return false;
      }
      if (!this.cfg.apiKey && /(^|\.)deepseek\.com$/i.test(new URL(this.cfg.endpoint).hostname)) {
        this.phase = 'error';
        this.status = '请先填写 DeepSeek API Key 并保存设置。';
        this.emit(true);
        return false;
      }
      this.running = true;
      this.setResumeIntent(true);
      this.restoreFastVideos(true);
      this.runToken++;
      this.busyJobId = null;
      this.phase = 'running';
      this.status = '正在连接课程，等待任务加载…';
      this.detail = '';
      this.advanceSignature = '';
      this.advanceAttempts = 0;
      this.advancingUntil = 0;
      this.emptySince = 0;
      this.failedPlayJobs.clear();
      this.lastAlert = null;
      this.log('开始自动学习。', {
        code: 'RUN_START',
        data: {
          version: VERSION, model: this.cfg.model, rate: this.cfg.rate, mute: this.cfg.mute, fastVideo: this.cfg.fastVideo,
          quizLoadTimeoutMs: this.cfg.quizLoadTimeoutMs, submitTimeoutMs: this.cfg.submitTimeoutMs,
          outcomeTimeoutMs: this.cfg.outcomeTimeoutMs, requestTimeoutMs: this.cfg.requestTimeoutMs,
          location: this.safeLocation(this.env.getLocation())
        }
      });
      this.emit(true);
      this.clearTimer();
      this.timer = this.env.setInterval(() => { this.tick(); }, 1000);
      this.tick();
      return true;
    }

    pause(reason, phase, options) {
      const wasRunning = this.running;
      const opts = options || {};
      const diagnosticJobid = this.busyJobId || opts.jobid || '';
      this.running = false;
      this.setResumeIntent(false);
      this.runToken++;
      this.clearTimer();
      this.busyJobId = null;
      this.tickBusy = false;
      this.phase = phase || 'paused';
      this.status = cleanText(reason) || '已暂停。';
      if (wasRunning) this.log(this.status, { level: opts.level || 'info', code: opts.code || 'PAUSED', data: opts.data, jobid: diagnosticJobid });
      this.restoreFastVideos(true);
      if (!opts.keepVideos && wasRunning) this.pauseUnfinishedVideos();
      this.emit(true);
    }

    finish(reason) {
      this.running = false;
      this.setResumeIntent(false);
      this.runToken++;
      this.clearTimer();
      this.busyJobId = null;
      this.restoreFastVideos(true);
      this.phase = 'done';
      this.status = cleanText(reason) || '当前课程已全部完成。';
      this.detail = '';
      this.log(this.status, { code: 'RUN_FINISHED' });
      this.emit(true);
    }

    pauseUnfinishedVideos() {
      try {
        const cards = this.cardsDocument();
        for (const task of getTasks(cards)) {
          if (task.type !== 'video' || task.finished) continue;
          const video = findVideo(safeFrameDocument(task.iframe));
          if (video && typeof video.pause === 'function' && !video.paused) video.pause();
        }
      } catch (_) { /* Best effort only. */ }
    }

    restoreFastVideos(cancelPending) {
      for (const state of Array.from(this.fastVideoJobs.values())) {
        if (state.timerId != null) {
          try { this.cancelFastTimer(state.timerId); } catch (_) { /* already fired */ }
          state.timerId = null;
        }
        if (state.patch) {
          try {
            if (cancelPending && state.patch.kind === 'bridge') cancelFastVideoPatch(state.patch);
            else restoreFastVideoPatch(state.patch);
          } catch (_) { /* best effort */ }
          state.patch.patched = false;
        }
        state.patched = false;
      }
      this.fastVideoJobs.clear();
    }

    docsSnapshot() {
      const top = this.topDocument();
      return top ? collectDocuments(top) : [];
    }

    urlInfo(value, base) {
      if (!value) return null;
      try {
        const url = new URL(String(value), base || undefined);
        const queryKeys = [];
        try {
          url.searchParams.forEach((_, key) => { if (!queryKeys.includes(key)) queryKeys.push(key); });
        } catch (_) { /* ignore */ }
        return { protocol: url.protocol, host: url.hostname, path: url.pathname, queryKeys: queryKeys.slice(0, 30) };
      } catch (_) {
        return { unparsed: true };
      }
    }

    safeLocation(loc) {
      try { return this.urlInfo(typeof loc === 'string' ? loc : loc && loc.href); }
      catch (_) { return { unavailable: true }; }
    }

    frameInfo(frame, index) {
      const info = { index: Number(index) || 0, present: Boolean(frame) };
      if (!frame) return info;
      try {
        info.id = cleanText(frame.id || '').slice(0, 100);
        info.name = cleanText(frame.getAttribute('name') || '').slice(0, 100);
        info.className = cleanText(frame.className || frame.getAttribute('class') || '').slice(0, 160);
        info.jobid = cleanText(frame.getAttribute('jobid') || '').slice(0, 100);
        const src = frame.getAttribute('src');
        if (src) {
          let base;
          try { base = frame.ownerDocument && frame.ownerDocument.location && frame.ownerDocument.location.href; } catch (_) { base = undefined; }
          info.src = this.urlInfo(src, base);
        }
      } catch (_) { info.attributeReadError = true; }
      try {
        const doc = safeFrameDocument(frame);
        info.accessible = Boolean(doc);
        if (doc) {
          info.readyState = doc.readyState || '';
          info.url = this.safeLocation(doc.location);
          info.title = cleanText(doc.title || '').slice(0, 100);
          info.questionCount = doc.querySelectorAll('.TiMu').length;
          info.submitCount = doc.querySelectorAll('a.btnSubmit, .btnSubmit').length;
          info.hasForm = Boolean(doc.getElementById('form1'));
        }
      } catch (_) { info.accessible = false; info.inspectError = true; }
      return info;
    }

    documentDiagnostic(doc, label, index) {
      const info = { label, index, readyState: '', url: null };
      try { info.readyState = doc.readyState || ''; info.url = this.safeLocation(doc.location); } catch (_) { info.locationError = true; }
      try { info.title = cleanText(doc.title || '').slice(0, 100); } catch (_) { /* ignore */ }
      try {
        const bodyText = cleanText(doc.body && (doc.body.innerText || doc.body.textContent) || '');
        info.bodyTextLength = bodyText.length;
        info.bodyExcerpt = bodyText.slice(0, 260);
        info.questionCount = doc.querySelectorAll('.TiMu').length;
        info.taskIconCount = doc.querySelectorAll('.ans-job-icon').length;
        info.finishedTaskCount = doc.querySelectorAll('.ans-job-finished').length;
        info.submitCount = doc.querySelectorAll('a.btnSubmit, .btnSubmit').length;
        info.hasForm = Boolean(doc.getElementById('form1'));
        info.frameCount = doc.querySelectorAll('iframe, frame').length;
      } catch (_) { info.domReadError = true; }
      return info;
    }

    popupInfo(doc) {
      try {
        const pop = doc.getElementById('workpop');
        if (!pop) return { present: false, visible: false };
        const content = pop.querySelector('#popcontent');
        const ok = pop.querySelector('#popok');
        return {
          present: true,
          visible: isElementVisible(pop),
          display: pop.style && pop.style.display || '',
          className: cleanText(pop.className || '').slice(0, 120),
          content: cleanText((content || pop).textContent || '').slice(0, 360),
          okText: cleanText(ok && ok.textContent || '').slice(0, 60),
          okPresent: Boolean(ok)
        };
      } catch (_) {
        return { present: false, visible: false, inspectError: true };
      }
    }

    taskDiagnostics(cardsDoc) {
      try {
        return getTasks(cardsDoc).slice(0, 50).map(task => ({
          jobid: task.jobid, type: task.type, finished: task.finished,
          containerId: cleanText(task.el && task.el.id || '').slice(0, 100),
          iframe: task.iframe ? this.frameInfo(task.iframe) : null
        }));
      } catch (_) { return []; }
    }

    ledgerDiagnostics(jobid) {
      const out = {};
      try {
        for (const key of Object.keys(this.ledger)) {
          if (!key.endsWith(':' + jobid)) continue;
          const entry = this.ledger[key] || {};
          out[entry.stage || 'unknown'] = {
            stage: entry.stage || '', at: entry.at || entry.at === 0 ? entry.at : null,
            submittedAt: entry.submittedAt || null, completedAt: entry.completedAt || null,
            reason: cleanText(entry.reason || entry.note || '').slice(0, 300)
          };
        }
      } catch (_) { /* ignore */ }
      return out;
    }

    collectPageDiagnostics(rootDoc) {
      const documents = [];
      const frames = [];
      try {
        const seen = new Set();
        const queue = [{ doc: rootDoc, label: 'top', depth: 0 }];
        while (queue.length && documents.length < 20) {
          const item = queue.shift();
          if (!item.doc || seen.has(item.doc)) continue;
          seen.add(item.doc);
          documents.push(this.documentDiagnostic(item.doc, item.label, documents.length));
          let elements = [];
          try { elements = [...item.doc.querySelectorAll('iframe, frame')].slice(0, 30); } catch (_) { elements = []; }
          for (let i = 0; i < elements.length; i++) {
            const frame = elements[i];
            const info = this.frameInfo(frame, i);
            info.parent = item.label;
            if (frames.length < 60) frames.push(info);
            const child = safeFrameDocument(frame);
            if (child && !seen.has(child) && item.depth < 4) {
              queue.push({ doc: child, label: item.label + '.frame[' + i + ']', depth: item.depth + 1 });
            }
          }
        }
      } catch (err) {
        return { documents, frames, snapshotError: this.errorText(err) };
      }
      return { documents, frames };
    }

    errorDetails(err) {
      if (!err) return { name: 'Error', message: '未知错误' };
      const out = {
        name: cleanText(err.name || 'Error').slice(0, 80),
        code: cleanText(err.code || '').slice(0, 80),
        message: this.errorText(err)
      };
      try {
        if (err.stack) out.stack = String(err.stack).split('\n').slice(0, 12).join('\n').slice(0, 3000);
        if (err.details && typeof err.details === 'object') out.details = err.details;
      } catch (_) { /* ignore */ }
      return out;
    }

    collectQuizDiagnostics(jobid, cardsDoc, task) {
      try {
        const top = this.topDocument();
        const cards = cardsDoc || this.cardsDocument();
        let preferred = task && task.iframe;
        if (!preferred && cards) {
          try { preferred = (findTaskByJob(cards, jobid) || {}).iframe || null; } catch (_) { preferred = null; }
        }
        const own = preferred ? safeFrameDocument(preferred) : null;
        const resolved = own ? findQuizDocument(own) : null;
        return {
          jobid,
          reason: 'state snapshot',
          ownTaskFrame: this.frameInfo(preferred, 0),
          ownFrameExtract: own ? this.documentDiagnostic(own, 'ownTaskFrame', 0) : null,
          resolvedQuizFrame: resolved ? this.documentDiagnostic(resolved, 'resolvedQuizFrame', 0) : null,
          resolvedQuizFrameNested: Boolean(resolved && own && resolved !== own),
          popup: top ? this.popupInfo(top) : null,
          lastAlert: this.lastAlert || null,
          tasks: this.taskDiagnostics(cards),
          ledger: this.ledgerDiagnostics(jobid),
          page: top ? this.collectPageDiagnostics(top) : null
        };
      } catch (err) {
        return { jobid, snapshotError: this.errorText(err) };
      }
    }

    recordTaskPlan(topDoc, cardsDoc, tasks) {
      try {
        const signature = this.courseId(topDoc, cardsDoc) + '|' +
          tasks.map(t => t.jobid + ':' + t.type + ':' + (t.finished ? '1' : '0')).join(',');
        if (this.planSignature === signature) return;
        this.planSignature = signature;
        const summarize = type => {
          const list = tasks.filter(t => t.type === type);
          return {
            total: list.length,
            finished: list.filter(t => t.finished).length,
            pending: list.filter(t => !t.finished).length
          };
        };
        const videos = summarize('video');
        const quizzes = summarize('quiz');
        const other = summarize('unsupported');
        const notes = [];
        if (!videos.total) notes.push('本章无视频任务');
        else if (!videos.pending) notes.push('视频均已完成，不再播放或触发');
        if (!quizzes.total) notes.push('本章无习题，不调用 AI 答题');
        else if (!quizzes.pending) notes.push('习题均已完成，不调用 AI 答题');
        if (other.total) notes.push('另有 ' + other.total + ' 项未识别任务');
        if (!notes.length) notes.push('只处理未完成任务');
        const describe = (label, value) => label + ' ' + value.total + ' 项（待处理 ' + value.pending + '，已完成 ' + value.finished + '）';
        const message = '任务检查：' + describe('视频', videos) + '，' + describe('习题', quizzes) +
          (other.total ? '，' + describe('其他', other) : '') + '；' + notes.join('；') + '。';
        this.diag('info', 'TASK_PLAN', message, {
          total: tasks.length,
          pending: tasks.filter(t => !t.finished).length,
          videos, quizzes, other,
          items: tasks.slice(0, 80).map(t => ({ jobid: t.jobid, type: t.type, finished: Boolean(t.finished) }))
        });
      } catch (_) { /* a diagnostic must never change task selection */ }
    }

    tick() {
      if (!this.running || this.tickBusy) return;
      this.tickBusy = true;
      try {
        const topDoc = this.topDocument();
        if (!topDoc) return;
        const docs = collectDocuments(topDoc);
        for (const doc of docs) {
          try { this.hookWindow(doc.defaultView); } catch (_) { /* ignore */ }
        }
        const humanCheck = detectHumanCheck(docs);
        if (humanCheck) {
          this.pause(humanCheck + '，已暂停自动作答与播放。请在页面完成后手动继续。', 'blocked');
          return;
        }
        const cardsDoc = this.cardsDocument();
        if (!cardsDoc) {
          this.setPhase('running', '正在等待任务列表加载…', '');
          return;
        }
        const tasks = getTasks(cardsDoc);
        if (!tasks.length) {
          if (!this.emptySince) this.emptySince = this.now();
          this.setPhase('running', '正在等待本章任务加载…', '');
          if (this.now() - this.emptySince >= 3500) {
            this.recordTaskPlan(topDoc, cardsDoc, tasks);
            this.maybeAdvance(topDoc, cardsDoc, tasks);
          }
          return;
        }
        this.emptySince = 0;
        this.recordTaskPlan(topDoc, cardsDoc, tasks);
        const done = tasks.filter(t => t.finished).length;
        this.detail = '本章任务 ' + done + '/' + tasks.length + (this.busyJobId ? ' · 正在处理答题' : '');

        let playing = null;
        for (const task of tasks) {
          if (task.type === 'video') {
            if (!task.finished) {
              if (this.ensureVideoPlaying(task)) playing = task.jobid;
              if (!this.running) return;
            } else {
              if (this.videoPercent.has(task.jobid)) this.videoPercent.delete(task.jobid);
              const fast = this.fastVideoJobs.get(task.jobid);
              if (fast) this.confirmFastVideo(task.jobid, fast);
            }
          }
        }
        if (!this.running) return;
        if (this.busyJobId) return;
        const unfinished = tasks.filter(t => !t.finished);
        const unsupported = unfinished.find(t => t.type === 'unsupported' || !t.jobid);
        if (unsupported) {
          this.pause('检测到暂不支持自动完成的任务类型或任务 ID。已停止，请手动处理该任务后继续。', 'blocked');
          return;
        }
        const quiz = unfinished.find(t => t.type === 'quiz');
        if (quiz) {
          const key = this.ledgerKeyFor(quiz.jobid, topDoc, cardsDoc);
          const entry = this.ledger[key];
          if (entry && entry.stage) {
            const why = entry.stage === 'failed'
              ? '上次提交被平台判定为未通过/需重做，已阻止自动重做。'
              : '本题已有提交记录，尚未检测到完成标记；为避免重复提交，已停止。';
            this.pause(why + '请到平台核对；如果确认未提交或可以重做，点击面板里的“清除本题提交记录”后再继续。', 'blocked');
            return;
          }
          this.launchQuiz(quiz.jobid);
          return;
        }
        if (unfinished.length === 0) {
          this.maybeAdvance(topDoc, cardsDoc, tasks);
        } else if (playing) {
          this.updatePlayingStatus(tasks, playing);
        }
      } catch (err) {
        const jobid = this.busyJobId || '';
        let snapshot = null;
        try { if (jobid) snapshot = this.collectQuizDiagnostics(jobid); } catch (_) { snapshot = null; }
        this.pause('运行检查失败：' + this.errorText(err), 'error', {
          level: 'error', code: 'RUN_CHECK_FAILED', jobid, data: { error: this.errorDetails(err), snapshot }
        });
      } finally {
        this.tickBusy = false;
        this.emit(false);
      }
    }

    errorText(err) {
      if (!err) return '未知错误';
      return cleanText(err.message || String(err)).slice(0, 500);
    }

    updatePlayingStatus(tasks, playingJob) {
      const done = tasks.filter(t => t.finished).length;
      const fast = this.fastVideoJobs.get(playingJob);
      if (fast && fast.stage !== 'confirmed' && fast.stage !== 'failed') {
        this.phase = 'fasting';
        this.status = fast.stage === 'triggered'
          ? '秒刷模式：已发送视频完成请求，等待平台确认…'
          : (fast.warmupAttempted
            ? '秒刷模式：已请求视频预加载，等待视频信息…'
            : '秒刷模式：等待视频时长加载…');
        this.detail = '本章任务 ' + done + '/' + tasks.length + ' · 秒刷：' +
          (fast.stage === 'triggered' ? '等待平台确认' : (fast.warmupAttempted ? '等待预加载后的时长' : '等待视频信息'));
        return;
      }
      let percent = this.videoPercent.get(playingJob);
      if (this.running && !this.busyJobId) {
        this.phase = 'playing';
        this.status = '正在真实播放课程视频' + (Number.isFinite(percent) ? '（' + Math.floor(percent) + '%）' : '') + '…';
      }
      this.detail = '本章任务 ' + done + '/' + tasks.length + (Number.isFinite(percent) ? ' · 视频 ' + Math.floor(percent) + '%' : '');
    }

    ensureVideoPlaying(task) {
      try {
        const found = findVideoInFrame(task.iframe);
        const doc = found.doc;
        const video = found.video;
        if (this.cfg.fastVideo) return this.ensureFastVideo(task, doc, video);
        if (!video) return false;
        if (video.muted !== this.cfg.mute) video.muted = this.cfg.mute;
        if (Math.abs(Number(video.playbackRate || 1) - this.cfg.rate) > 0.01) {
          try {
            video.playbackRate = this.cfg.rate;
          } catch (_) {
            if (!this.videoRates.has(task.jobid)) {
              this.videoRates.set(task.jobid, true);
              this.log('浏览器未接受 ' + this.cfg.rate + 'x，视频将使用可用倍速播放。');
            }
          }
        }
        if (Number.isFinite(Number(video.duration)) && Number(video.duration) > 0 && Number.isFinite(Number(video.currentTime))) {
          this.videoPercent.set(task.jobid, Math.min(100, Math.max(0, Number(video.currentTime) / Number(video.duration) * 100)));
        }
        if (video.paused && !video.ended) {
          const playResult = video.play();
          if (playResult && typeof playResult.catch === 'function') {
            playResult.catch(err => {
              if (!this.running) return;
              const name = err && err.name;
              if (name === 'NotAllowedError') {
                this.pause('浏览器阻止了自动播放。请先点击页面视频的播放按钮，再点击本面板“继续/开始”。', 'blocked');
              } else if (name !== 'AbortError' && !this.failedPlayJobs.has(task.jobid)) {
                this.failedPlayJobs.add(task.jobid);
                this.log('视频暂时无法播放：' + cleanText(err && err.message || name || '未知原因'));
              }
            });
          }
        }
        if (this.running && !this.busyJobId) {
          this.phase = 'playing';
          const pct = this.videoPercent.get(task.jobid);
          this.status = '正在真实播放课程视频' + (Number.isFinite(pct) ? '（' + Math.floor(pct) + '%）' : '') + '…';
        }
        return true;
      } catch (err) {
        if (!this.failedPlayJobs.has(task.jobid)) {
          this.failedPlayJobs.add(task.jobid);
          this.log('播放检查失败：' + this.errorText(err));
        }
        return false;
      }
    }

    fastVideoData(state) {
      return {
        stage: state.stage,
        via: state.via || '',
        duration: Number.isFinite(Number(state.duration)) ? Number(state.duration) : null,
        patched: Boolean(state.patched),
        completionScheduled: Boolean(state.completionScheduled),
        completionCalled: Boolean(state.completionCalled),
        completionError: state.completionError || '',
        triggerError: state.error || '',
        waitReason: state.waitReason || '',
        warmupAttempted: Boolean(state.warmupAttempted),
        warmupError: state.warmupError || '',
        readiness: state.readiness || null,
        elapsedMs: state.triggeredAt ? Math.max(0, Math.round(this.now() - state.triggeredAt)) : 0,
        waitedMs: Math.max(0, Math.round(this.now() - state.firstSeenAt))
      };
    }

    fastVideoReadiness(video, result) {
      const r = result || {};
      const finiteNumber = value => {
        try { const n = Number(value); return Number.isFinite(n) ? n : null; } catch (_) { return null; }
      };
      const out = {
        phase: r.phase || '',
        error: cleanText(r.error || '').slice(0, 240),
        via: r.via || '',
        bridge: Boolean(r.bridge),
        videoFound: Boolean(video),
        videojsAvailable: Boolean(r.videojsAvailable),
        playerFound: Boolean(r.playerFound),
        warmupAttempted: Boolean(r.warmupAttempted),
        warmupError: cleanText(r.warmupError || '').slice(0, 240),
        duration: null,
        currentTime: null,
        readyState: null,
        networkState: null,
        paused: null,
        ended: null,
        hasSource: false,
        mediaError: null
      };
      if (!video) return out;
      try { out.duration = finiteNumber(video.duration); } catch (_) { /* ignore */ }
      try { out.currentTime = finiteNumber(video.currentTime); } catch (_) { /* ignore */ }
      try { out.readyState = finiteNumber(video.readyState); } catch (_) { /* ignore */ }
      try { out.networkState = finiteNumber(video.networkState); } catch (_) { /* ignore */ }
      try { out.paused = typeof video.paused === 'boolean' ? video.paused : null; } catch (_) { /* ignore */ }
      try { out.ended = typeof video.ended === 'boolean' ? video.ended : null; } catch (_) { /* ignore */ }
      try { out.hasSource = Boolean(video.currentSrc || video.src || (video.querySelector && video.querySelector('source'))); } catch (_) { /* ignore */ }
      try {
        const attr = typeof video.getAttribute === 'function' ? video.getAttribute('data-hust-fast-warm-error') : '';
        if (!out.warmupError && attr) out.warmupError = cleanText(attr).slice(0, 180);
      } catch (_) { /* ignore */ }
      try {
        if (video.error) {
          out.mediaError = {
            code: finiteNumber(video.error.code),
            message: cleanText(video.error.message || '').slice(0, 160)
          };
        }
      } catch (_) { /* ignore */ }
      return out;
    }

    failFastVideo(jobid, state, code, reason) {
      state.stage = 'failed';
      state.error = reason;
      const data = this.fastVideoData(state);
      this.pause(reason, 'blocked', { level: 'error', code, jobid, data });
      return false;
    }

    // Every call either leaves one job in a bounded waiting/triggered state or
    // pauses with a concrete reason. It never triggers the same job repeatedly.
    ensureFastVideo(task, doc, video) {
      const jobid = task.jobid;
      const now = this.now();
      let state = this.fastVideoJobs.get(jobid);
      if (!state) {
        state = {
          stage: 'waiting', firstSeenAt: now, triggeredAt: 0, via: '', duration: NaN,
          patched: false, patch: null, completionScheduled: false, completionCalled: false,
          completionError: '', timerId: null, error: '', completionFn: null,
          waitReason: '', warmupAttempted: false, warmupError: '', warmupLogged: false,
          readiness: null, lastWaitLogAt: 0
        };
        this.fastVideoJobs.set(jobid, state);
      }
      if (state.stage === 'failed' || state.stage === 'confirmed') return false;
      if (state.stage === 'triggered') {
        if (now - state.triggeredAt >= this.fastVideoConfirmWaitMs) {
          return this.failFastVideo(jobid, state, 'FAST_VIDEO_UNCONFIRMED',
            '秒刷模式：已触发结束事件，但等待平台完成标记超时，已暂停。请检查日志或恢复普通播放。');
        }
        if (!this.busyJobId) {
          this.phase = 'fasting';
          this.status = '秒刷模式：已发送视频完成请求，等待平台确认…';
        }
        return true;
      }
      let result;
      try {
        result = triggerFastVideo(video, doc, {
          useBridge: this.env.pageBridge !== false,
          jobid,
          completeDelayMs: Math.max(0, Number(this.fastVideoCompleteDelayMs) || 0),
          allowWarmup: !state.warmupAttempted
        });
      } catch (err) {
        result = { ready: true, ok: false, error: this.errorText(err) };
      }
      if (!result || (!result.ready && !result.ok)) {
        const reason = result && result.error || '等待视频时长和播放器加载';
        state.error = '';
        state.waitReason = reason;
        state.warmupAttempted = state.warmupAttempted || Boolean(result && result.warmupAttempted);
        state.readiness = this.fastVideoReadiness(video, result);
        state.warmupAttempted = state.warmupAttempted || state.readiness.warmupAttempted;
        const liveWarmupError = cleanText((result && result.warmupError) || state.readiness.warmupError || '').slice(0, 180);
        if (liveWarmupError) state.warmupError = liveWarmupError;
        state.readiness.warmupAttempted = state.warmupAttempted;
        state.readiness.warmupError = state.warmupError || state.readiness.warmupError;
        const waitedMs = Math.max(0, Math.round(now - state.firstSeenAt));
        if (state.warmupAttempted && !state.warmupLogged) {
          state.warmupLogged = true;
          this.log('秒刷模式：视频信息尚未就绪，已请求预加载；仍未发送视频完成请求。', {
            code: 'FAST_VIDEO_WARMUP', jobid,
            data: Object.assign({ waitedMs }, state.readiness)
          });
        }
        if (!state.lastWaitLogAt || now - state.lastWaitLogAt >= 5000) {
          state.lastWaitLogAt = now;
          this.recordDiagnostic('info', 'FAST_VIDEO_WAITING',
            '秒刷模式仍在等待：' + cleanText(reason).slice(0, 180) + '。',
            Object.assign({ waitedMs }, state.readiness), jobid);
        }
        if (now - state.firstSeenAt >= this.fastVideoLoadWaitMs) {
          const detail = cleanText(reason + (state.warmupError ? '；预加载/播放报错：' + state.warmupError : '')).slice(0, 320);
          return this.failFastVideo(jobid, state, 'FAST_VIDEO_NOT_READY',
            '秒刷模式：等待视频时长或播放器就绪超时（最后状态：' + detail + '）。没有发送完成请求，已暂停。请检查视频是否已加载，或恢复普通播放。');
        }
        if (!this.busyJobId) {
          this.phase = 'fasting';
          this.status = state.warmupAttempted
            ? '秒刷模式：已请求视频预加载，等待视频信息…'
            : '秒刷模式：等待视频时长加载…';
        }
        return true;
      }
      if (!result.ok) {
        state.via = result.via || '';
        state.duration = Number(result.duration);
        const detail = cleanText(result.error || '未知错误').slice(0, 160);
        return this.failFastVideo(jobid, state, 'FAST_VIDEO_TRIGGER_FAILED',
          '秒刷模式：触发视频结束事件失败（' + (state.via || '未知播放器') + '：' + detail + '）。已暂停，没有改用普通播放。');
      }
      state.stage = 'triggered';
      state.triggeredAt = now;
      state.via = result.via || '';
      state.duration = Number(result.duration);
      state.patch = result.patch || null;
      state.patched = Boolean(result.patched);
      state.completionScheduled = Boolean(result.completionScheduled);
      state.completionFn = typeof result.completionFn === 'function' ? result.completionFn : null;
      state.error = '';
      const data = this.fastVideoData(state);
      data.inputRate = this.cfg.rate;
      this.log('秒刷模式已触发视频结束事件（' + (state.via || '未知播放器') + '），等待平台确认。', {
        code: 'FAST_VIDEO_TRIGGERED', jobid, data
      });
      if (!this.busyJobId) {
        this.phase = 'fasting';
        this.status = '秒刷模式：已发送视频完成请求，等待平台确认…';
      }
      if (state.completionFn) {
        const completionFn = state.completionFn;
        const delay = Math.max(0, Number(this.fastVideoCompleteDelayMs) || 0);
        state.timerId = this.scheduleFastTimer(() => {
          state.timerId = null;
          try {
            completionFn();
            state.completionCalled = true;
            this.log('秒刷模式已调用页面完成回调 ed_complete，等待平台完成标记。', {
              code: 'FAST_VIDEO_COMPLETE_CALLED', jobid, data: this.fastVideoData(state)
            });
          } catch (err) {
            state.completionError = this.errorText(err);
            const failureData = this.fastVideoData(state);
            this.log('秒刷模式：页面完成回调报错：' + state.completionError, {
              level: 'error', code: 'FAST_VIDEO_COMPLETE_FAILED', jobid, data: failureData
            });
            if (this.running && this.fastVideoJobs.get(jobid) === state) {
              state.stage = 'failed';
              state.error = state.completionError;
              this.pause('秒刷模式：页面完成回调报错，已暂停以防重复触发。', 'blocked', {
                level: 'error', code: 'FAST_VIDEO_COMPLETE_FAILED', jobid, data: failureData
              });
            }
          }
        }, delay);
      }
      return true;
    }

    confirmFastVideo(jobid, state) {
      const elapsedMs = state.triggeredAt ? Math.max(0, Math.round(this.now() - state.triggeredAt)) : 0;
      const data = Object.assign(this.fastVideoData(state), { elapsedMs });
      let restored = false;
      if (state.patch) {
        try {
          restored = restoreFastVideoPatch(state.patch);
        } catch (_) { /* non-fatal */ }
        state.patch.patched = false;
      }
      data.restored = Boolean(restored);
      state.patched = false;
      state.stage = 'confirmed';
      this.fastVideoJobs.delete(jobid);
      // Deliberately keep a still-pending direct completion timer: a later
      // platform status marker must not skip the ed_complete callback entirely.
      this.log('秒刷模式：平台已确认视频完成。', { code: 'FAST_VIDEO_CONFIRMED', jobid, data });
    }

    maybeAdvance(topDoc, cardsDoc, tasks) {
      if (this.now() < this.advancingUntil) return;
      let popup = null;
      try { popup = topDoc.getElementById('workpop'); } catch (_) { popup = null; }
      if (isElementVisible(popup)) {
        this.pause('检测到平台确认/结果弹窗，自动导航已停止，请查看弹窗内容。', 'blocked');
        return;
      }
      const signature = this.courseId(topDoc, cardsDoc) + '|' + tasks.map(t => t.jobid + ':' + (t.finished ? '1' : '0')).join(',');
      if (this.advanceSignature !== signature) {
        this.advanceSignature = signature;
        this.advanceAttempts = 0;
      }
      let candidates = [];
      try { candidates = [...topDoc.querySelectorAll('.prev_next.next, .prevNextFocusNext.next, a.next')]; } catch (_) { candidates = []; }
      const next = candidates.find(el => isElementVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
      if (!next) {
        this.finish('当前课程没有可用的“下一节”按钮，已全部完成。');
        return;
      }
      if (this.advanceAttempts >= 1) {
        this.pause('已点击“下一节”，但页面未进入新任务，继续点击可能重复导航，已暂停。请检查页面是否弹出了提示后继续。', 'blocked');
        return;
      }
      this.advanceAttempts++;
      this.advancingUntil = this.now() + 12000;
      this.phase = 'advancing';
      this.status = '本节任务已全部完成，正在进入下一节…';
      this.detail = '';
      this.log('本节任务全部完成，点击页面原生“下一节”。');
      this.emit(true);
      try {
        next.click();
      } catch (err) {
        this.pause('点击“下一节”失败：' + this.errorText(err), 'error');
      }
    }

    launchQuiz(jobid) {
      if (this.busyJobId) return;
      const token = this.runToken;
      this.busyJobId = jobid;
      this.handleQuiz(jobid, token).then(() => {
        if (token !== this.runToken) return;
        this.busyJobId = null;
        this.emit(true);
      }).catch(err => {
        if (token !== this.runToken) return;
        const error = this.errorDetails(err);
        let snapshot = null;
        try { snapshot = this.collectQuizDiagnostics(jobid, this.cardsDocument(), null); } catch (_) { snapshot = null; }
        this.busyJobId = null;
        let ledgerState = null;
        try {
          const top = this.topDocument();
          const cards = this.cardsDocument();
          ledgerState = this.ledger[this.ledgerKeyFor(jobid, top, cards)];
        } catch (_) { /* ignore */ }
        if (ledgerState && (ledgerState.stage === 'requested' || ledgerState.stage === 'submitted')) {
          this.pause('提交状态未确认，已停止以防重复提交。请到平台核对；如确认未提交，点击“清除本题提交记录”后再继续。原因：' + this.errorText(err), 'blocked', {
            level: 'error', code: 'QUIZ_SUBMISSION_UNCONFIRMED', jobid,
            data: { error, snapshot }
          });
        } else {
          this.pause('自动答题已暂停：' + this.errorText(err), 'error', {
            level: 'error', code: 'QUIZ_FAILED', jobid,
            data: { error, snapshot }
          });
        }
      });
    }

    async waitWhile(token, ms) {
      await this.env.sleep(ms);
      return this.running && token === this.runToken;
    }

    async handleQuiz(jobid, token) {
      if (!this.running || token !== this.runToken) return;
      this.lastAlert = null;
      this.phase = 'thinking';
      this.status = '正在等待答题页面加载…';
      this.emit(true);
      let cardsDoc = this.cardsDocument();
      let task = findTaskByJob(cardsDoc, jobid);
      let workDoc = findWorkDocument(cardsDoc, task && task.iframe);
      let questions = null;
      const loadStarted = this.now();
      const loadDeadline = loadStarted + this.cfg.quizLoadTimeoutMs;
      let frameFoundLogged = false;
      let lastExtractError = null;
      this.diag('info', 'QUIZ_WAIT_START', '开始等待答题页面加载。', {
        timeoutMs: this.cfg.quizLoadTimeoutMs,
        cardsAvailable: Boolean(cardsDoc),
        workFrameAvailable: Boolean(workDoc),
        task: task ? this.frameInfo(task.iframe) : null
      });
      while (this.running && token === this.runToken) {
        cardsDoc = this.cardsDocument();
        task = findTaskByJob(cardsDoc, jobid);
        if (!task) {
          this.markLedger(this.ledgerKeyFor(jobid, this.topDocument(), cardsDoc), { stage: 'done', completedAt: this.now(), note: 'task disappeared before answering' });
          this.log('答题任务已不在待办列表中，按已完成处理。');
          return;
        }
        if (task.finished) {
          this.markLedger(this.ledgerKeyFor(jobid, this.topDocument(), cardsDoc), { stage: 'done', completedAt: this.now(), note: 'already finished' });
          this.log('答题任务已完成。');
          return;
        }
        workDoc = findWorkDocument(cardsDoc, task && task.iframe);
        if (workDoc) {
          if (!frameFoundLogged) {
            frameFoundLogged = true;
            const taskOuterDoc = task && task.iframe ? safeFrameDocument(task.iframe) : null;
            const nestedInTaskFrame = Boolean(taskOuterDoc && taskOuterDoc !== workDoc);
            this.diag('info', 'QUIZ_WORK_FRAME_FOUND', nestedInTaskFrame
              ? '已在本任务的嵌套 iframe 中找到答题文档，继续等待题目渲染。'
              : '已找到可访问的答题文档，继续等待题目渲染。', {
              elapsedMs: this.now() - loadStarted,
              task: this.frameInfo(task && task.iframe),
              nestedInTaskFrame,
              workDoc: this.documentDiagnostic(workDoc, 'workDoc', 0),
              taskOuterDoc: nestedInTaskFrame ? this.documentDiagnostic(taskOuterDoc, 'taskOuterDoc', 0) : null
            });
          }
          try {
            questions = extractQuestions(workDoc);
            this.diag('info', 'QUIZ_LOADED', '已从答题页面提取到题目。', {
              elapsedMs: this.now() - loadStarted,
              questionCount: questions.length,
              kinds: questions.map(q => q.kind).slice(0, 80),
              types: questions.map(q => q.typeCode).slice(0, 80)
            });
            break;
          } catch (err) {
            if (err.code !== 'QUIZ_NOT_LOADED') {
              this.diag('error', 'QUIZ_EXTRACT_ERROR', '读取答题页面内容时出现异常。', {
                elapsedMs: this.now() - loadStarted, error: this.errorDetails(err),
                workDoc: this.documentDiagnostic(workDoc, 'workDoc', 0)
              });
              throw err;
            }
            lastExtractError = this.errorDetails(err);
          }
        }
        if (this.now() >= loadDeadline) {
          const details = {
            timeoutMs: this.cfg.quizLoadTimeoutMs,
            elapsedMs: this.now() - loadStarted,
            workDocAccessible: Boolean(workDoc),
            lastExtractError,
            task: this.frameInfo(task && task.iframe)
          };
          this.diag('error', 'QUIZ_LOAD_TIMEOUT', '等待答题页面加载超时，未找到可作答题目。', details);
          throw new UserFacingError('等待答题页面加载超时，未找到可作答题目。', 'QUIZ_NOT_LOADED', details);
        }
        this.status = '正在等待答题页面加载…';
        this.emit(true);
        if (!(await this.waitWhile(token, 500))) return;
      }
      if (!this.running || token !== this.runToken || !questions) return;
      const unsupported = questions.filter(q => q.kind === 'unsupported');
      if (unsupported.length) {
        throw new QuizFormatError('第 ' + unsupported.map(q => q.index + 1).join('、') + ' 题是暂不支持的题型或交互结构；为安全起见未作答、未提交。', 'QUIZ_FORMAT');
      }
      const formSignature = getFormSignature(questions);
      let answers = null;
      const cached = this.answerCache.get(jobid);
      if (cached && cached.signature === formSignature) {
        answers = cached.answers;
        this.log('本题已有本次会话的答案，继续填答（不重复请求 AI）。');
        this.diag('info', 'ANSWER_CACHE_HIT', '本题使用本次会话已有答案，未重复请求 AI。', { jobid, questionCount: questions.length });
      } else {
        answers = await this.requestAnswers(questions, token);
        if (!this.running || token !== this.runToken) return;
        this.answerCache.set(jobid, { signature: formSignature, answers });
      }
      if (!this.running || token !== this.runToken) return;
      cardsDoc = this.cardsDocument();
      task = findTaskByJob(cardsDoc, jobid);
      if (!task) {
        this.markLedger(this.ledgerKeyFor(jobid, this.topDocument(), cardsDoc), { stage: 'done', completedAt: this.now(), note: 'task disappeared before submit' });
        return;
      }
      if (task.finished) {
        this.markLedger(this.ledgerKeyFor(jobid, this.topDocument(), cardsDoc), { stage: 'done', completedAt: this.now(), note: 'finished before submit' });
        return;
      }
      workDoc = findWorkDocument(cardsDoc, task && task.iframe) || workDoc;
      // Re-read immediately before clicking so every option and hidden answer field matches the current DOM.
      questions = extractQuestions(workDoc);
      const latestSignature = getFormSignature(questions);
      if (latestSignature !== formSignature) {
        this.answerCache.delete(jobid);
        throw new UserFacingError('答题页面在模型作答期间发生了更新，为防错填已暂停。请继续一次以重新读取题目。', 'QUIZ_CHANGED');
      }
      this.phase = 'answering';
      this.status = 'AI 已返回答案，正在填答并核对…';
      this.emit(true);
      const fillCount = questions.filter(q => q.kind === 'fill').length;
      if (fillCount) {
        this.diag('info', 'QUIZ_FILL_START', '开始填写并回读填空题富文本编辑器。', {
          jobid, questionCount: questions.length, fillQuestionCount: fillCount,
          blankCount: questions.reduce((sum, q) => sum + (q.blanks ? q.blanks.length : 0), 0)
        });
      }
      try {
        await applyAnswers(workDoc, questions, answers);
      } catch (err) {
        this.diag('error', 'QUIZ_FILL_ERROR', '填写答案或回读校验失败，尚未点击提交。', {
          jobid, elapsedMs: this.now() - loadStarted, error: this.errorDetails(err)
        });
        throw err;
      }
      this.log('已填答 ' + questions.length + ' 题' + (fillCount ? '（含填空题）' : '') + '，并通过页面回读校验。');
      this.diag('info', 'QUIZ_FILLED', '已填答并通过页面回读校验。', {
        jobid, questionCount: questions.length,
        fillQuestionCount: fillCount,
        answers: questions.map(q => q.kind === 'fill'
          ? { qid: q.qid, kind: q.kind, typeCode: q.typeCode, filledBlanks: q.blanks.length }
          : { qid: q.qid, kind: q.kind, typeCode: q.typeCode, selected: (answers.get(q.qid) || []).slice() }).slice(0, 80)
      });
      if (!(await this.waitWhile(token, 250))) return;
      if (!this.running || token !== this.runToken) return;
      // Re-read once more after the short UI settle delay.
      const verifyCards = this.cardsDocument();
      const verifyTask = findTaskByJob(verifyCards, jobid);
      const verifyDoc = findWorkDocument(verifyCards, verifyTask && verifyTask.iframe);
      if (!verifyDoc) {
        throw new UserFacingError('填答后页面结构发生变化，已停止提交。', 'QUIZ_CHANGED');
      }
      const verifyQuestions = extractQuestions(verifyDoc);
      if (getFormSignature(verifyQuestions) !== formSignature) {
        throw new UserFacingError('填答后页面结构发生变化，已停止提交。', 'QUIZ_CHANGED');
      }
      for (const q of verifyQuestions) {
        if (q.kind === 'fill') {
          verifyFillAnswers(verifyDoc, q, answers.get(q.qid));
          continue;
        }
        const fresh = inspectChoiceAnswer(q, answers.get(q.qid));
        if (!fresh.ok) {
          throw new UserFacingError('提交前二次校验发现第 ' + (q.index + 1) + ' 题选项发生变化，已停止。', 'QUIZ_FILL');
        }
      }
      const topDoc = this.topDocument();
      let existingPopup = null;
      try { existingPopup = topDoc.getElementById('workpop'); } catch (_) { existingPopup = null; }
      if (isElementVisible(existingPopup)) throw new UserFacingError('提交前页面已存在确认弹窗，为避免误确认已暂停。', 'QUIZ_POPUP');
      const submitButton = verifyDoc.querySelector('a.btnSubmit, .btnSubmit');
      if (!submitButton) throw new UserFacingError('未找到平台的提交按钮。', 'QUIZ_SUBMIT');
      const key = this.ledgerKeyFor(jobid, topDoc, cardsDoc);
      const requestStarted = this.now();
      this.lastAlert = null;
      // Write-ahead intent: once a submit can have reached the server, never auto-resubmit without a human reset.
      this.markLedger(key, { stage: 'requested', at: requestStarted, jobid });
      this.phase = 'submitting';
      this.status = '已填答，正在通过平台原生按钮提交并等待确认框…';
      this.emit(true);
      this.diag('info', 'SUBMIT_CLICK', '即将点击平台原生提交按钮。', {
        jobid, questionCount: questions.length, submitText: cleanText(submitButton.textContent).slice(0, 80),
        submitButtonClass: cleanText(submitButton.className || '').slice(0, 160),
        submitTimeoutMs: this.cfg.submitTimeoutMs
      });
      submitButton.click();
      this.diag('info', 'SUBMIT_CLICKED', '已点击平台原生提交按钮，开始等待确认框。', { jobid });
      let popupSeen = false;
      const popupDeadline = requestStarted + this.cfg.submitTimeoutMs;
      while (this.running && token === this.runToken) {
        if (this.lastAlert && this.lastAlert.at >= requestStarted - 20) {
          throw new UserFacingError('平台提示：' + (this.lastAlert.text || '未知提示'), 'NATIVE_ALERT');
        }
        let pop = null;
        try { pop = this.topDocument().getElementById('workpop'); } catch (_) { pop = null; }
        if (isElementVisible(pop)) {
          popupSeen = true;
          let content = '';
          let ok = null;
          try {
            content = cleanText((pop.querySelector('#popcontent') || pop).textContent);
            ok = pop.querySelector('#popok');
          } catch (_) { /* handled below */ }
          const okText = cleanText(ok && ok.textContent);
          this.diag('info', 'CONFIRM_POPUP_SEEN', '检测到平台提交确认框。', {
            jobid, content: content.slice(0, 200), okText: okText.slice(0, 60), popup: this.popupInfo(this.topDocument())
          });
          // Only confirm the expected, fully answered native prompt. Never auto-accept "unfinished questions" or other warnings.
          if (!/^确认提交[？?]?$/.test(content) || !/^(提交|确定)$/.test(okText)) {
            throw new UserFacingError('平台确认框不是预期的“确认提交？”：' + content.slice(0, 160) + '；已停止，未确认。', 'QUIZ_POPUP');
          }
          this.diag('info', 'CONFIRM_CLICK', '确认框内容符合预期，即将点击确认。', { jobid, okText });
          ok.click();
          this.markLedger(key, { stage: 'submitted', submittedAt: this.now(), jobid });
          this.log('已在原生确认框点击“' + okText + '”，等待平台结果…');
          this.diag('info', 'SUBMIT_CONFIRMED', '已点击确认框，等待平台判分与完成标记。', { jobid, outcomeTimeoutMs: this.cfg.outcomeTimeoutMs });
          this.status = '已确认提交，正在等待平台判分与完成标记…';
          this.emit(true);
          break;
        }
        if (this.now() >= popupDeadline) {
          throw new UserFacingError('点击提交后未在 ' + Math.round(this.cfg.submitTimeoutMs / 1000) + ' 秒内等到提交确认框。', 'QUIZ_POPUP_TIMEOUT');
        }
        if (!(await this.waitWhile(token, 350))) return;
      }
      if (!popupSeen || !this.running || token !== this.runToken) return;
      const outcomeDeadline = this.now() + this.cfg.outcomeTimeoutMs;
      while (this.running && token === this.runToken) {
        if (this.lastAlert && this.lastAlert.at >= requestStarted - 20) {
          const text = this.lastAlert.text || '未知提示';
          this.markLedger(key, { stage: 'failed', at: this.now(), reason: text });
          this.pause('平台提示：' + text + '。已暂停，不会自动重做或重复提交。', 'blocked');
          return;
        }
        cardsDoc = this.cardsDocument();
        task = findTaskByJob(cardsDoc, jobid);
        if (!task || task.finished) {
          this.markLedger(key, { stage: 'done', completedAt: this.now(), jobid });
          this.answerCache.delete(jobid);
          this.log('答题任务已确认完成' + (task ? '（平台已标记任务点完成）' : '（任务已离开待办列表）') + '。');
          this.diag('info', 'OUTCOME_COMPLETED', '答题任务已确认完成。', {
            jobid, finishedMarker: Boolean(task && task.finished), taskPresent: Boolean(task),
            task: task ? this.frameInfo(task.iframe) : null
          });
          return;
        }
        let resultPopup = null;
        try { resultPopup = this.topDocument().getElementById('workpop'); } catch (_) { resultPopup = null; }
        if (isElementVisible(resultPopup)) {
          const text = cleanText(resultPopup.textContent);
          if (/很遗憾|未达到|未通过|及格线|重做|再接再厉/.test(text)) {
            this.markLedger(key, { stage: 'failed', at: this.now(), reason: text.slice(0, 240), jobid });
            this.diag('error', 'OUTCOME_FAILED', '平台反馈未通过或需要重做。', {
              jobid, text: text.slice(0, 400), popup: this.popupInfo(this.topDocument())
            });
            this.pause('平台反馈未通过/需重做，已暂停。工具不会自动重复提交或消耗重做机会；请阅读平台弹窗，确认可以重做后清除本题记录再开始。', 'blocked');
            return;
          }
          // It may be in the middle of closing the confirmation dialog. Wait for it to disappear.
        }
        if (this.now() >= outcomeDeadline) {
          throw new UserFacingError('确认提交后 ' + Math.round(this.cfg.outcomeTimeoutMs / 1000) + ' 秒内未检测到任务完成标记。', 'OUTCOME_TIMEOUT');
        }
        if (!(await this.waitWhile(token, 700))) return;
      }
    }

    async requestAnswers(questions, token) {
      let lastError = null;
      let previousReply = null;
      for (let attempt = 1; attempt <= this.cfg.answerAttempts; attempt++) {
        if (!this.running || token !== this.runToken) return null;
        this.phase = 'thinking';
        this.status = 'AI 正在作答（共 ' + questions.length + ' 题，第 ' + attempt + '/' + this.cfg.answerAttempts + ' 次）…';
        this.emit(true);
        const messages = buildMessages(questions, previousReply, lastError && lastError.message, { webSearch: this.cfg.webSearch === true });
        const requestStarted = this.now();
        const requestSummary = {
          attempt, maxAttempts: this.cfg.answerAttempts, questionCount: questions.length,
          model: this.cfg.model, webSearch: this.cfg.webSearch === true, endpoint: this.urlInfo(this.cfg.endpoint),
          requestTimeoutMs: this.cfg.requestTimeoutMs, maxTokens: this.cfg.maxTokens,
          requestChars: messages.reduce((sum, item) => sum + String(item && item.content || '').length, 0),
          correctionRound: attempt > 1
        };
        this.diag('info', 'AI_REQUEST_START', '开始请求 AI 作答。', requestSummary);
        let reply;
        let responseMeta;
        try {
          const response = normalizeRequestReply(await this.env.request(this.cfg, messages));
          reply = response.content;
          responseMeta = response.meta;
        } catch (err) {
          // Network/HTTP errors are user-facing and should not be retried against a paid endpoint automatically.
          if (this.running && token === this.runToken) {
            this.phase = 'error';
            const failureData = Object.assign({}, requestSummary, {
              elapsedMs: this.now() - requestStarted, error: this.errorDetails(err)
            });
            this.diag('error', 'AI_REQUEST_FAILED', 'AI 请求失败。', failureData);
            this.log('AI 请求失败：' + this.errorText(err), { level: 'error', code: 'AI_REQUEST_FAILED', data: failureData });
          }
          throw err;
        }
        if (!this.running || token !== this.runToken) return null;
        this.diag('info', 'AI_RESPONSE_RECEIVED', '收到 AI 接口返回内容。', {
          attempt, elapsedMs: this.now() - requestStarted, replyChars: String(reply || '').length,
          webSearch: this.cfg.webSearch === true, ...responseMeta
        });
        previousReply = reply;
        try {
          const parsed = parseModelOutput(reply, questions);
          const searchNote = this.cfg.webSearch === true
            ? ' 本次联网检索 ' + (Number(responseMeta.searchRequests) || 0) + ' 次，读取 ' + (Number(responseMeta.fetchRequests) || 0) + ' 次。'
            : '';
          this.log('AI 已返回 ' + questions.length + ' 题的结构化答案。' + searchNote);
          this.diag('info', 'AI_ANSWER_ACCEPTED', 'AI 返回的结构化答案已通过本地校验。', {
            attempt, elapsedMs: this.now() - requestStarted, answerCount: parsed.size,
            webSearch: this.cfg.webSearch === true, searchRequests: Number(responseMeta.searchRequests) || 0,
            fetchRequests: Number(responseMeta.fetchRequests) || 0
          });
          return parsed;
        } catch (err) {
          if (!(err instanceof UserFacingError) || err.code !== 'AI_FORMAT') throw err;
          lastError = err;
          const formatError = Object.assign({}, requestSummary, {
            elapsedMs: this.now() - requestStarted, error: this.errorDetails(err)
          });
          this.diag('warn', 'AI_FORMAT_INVALID', '模型输出未通过本地格式校验。', formatError);
          this.log('模型输出校验失败（第 ' + attempt + ' 次）：' + err.message, { level: 'warn', code: 'AI_FORMAT_INVALID', data: formatError });
          if (attempt < this.cfg.answerAttempts) {
            this.status = '模型答案格式有误，正在请求修正…';
            this.emit(true);
          }
        }
      }
      throw new UserFacingError('模型连续 ' + this.cfg.answerAttempts + ' 次未按格式返回有效答案：' + this.errorText(lastError), 'AI_FORMAT');
    }

    clearCurrentRecord() {
      try {
        const top = this.topDocument();
        const cards = this.cardsDocument();
        if (!cards) {
          this.status = '未找到课程任务列表。';
          this.emit(true);
          return false;
        }
        let jobid = this.busyJobId;
        if (!jobid) {
          const q = getTasks(cards).find(t => t.type === 'quiz' && !t.finished);
          if (q) jobid = q.jobid;
        }
        if (!jobid) {
          this.status = '当前没有待处理的答题任务可清除。';
          this.emit(true);
          return false;
        }
        this.pause('已清除本题提交记录，可以重新开始自动学习。', 'paused');
        const key = this.ledgerKeyFor(jobid, top, cards);
        delete this.ledger[key];
        this.answerCache.delete(jobid);
        this.saveLedger();
        this.advanceSignature = '';
        this.advanceAttempts = 0;
        this.advancingUntil = 0;
        this.lastAlert = null;
        this.log('已清除题目的本地提交记录（' + jobid + '），未修改平台数据。');
        this.emit(true);
        return true;
      } catch (err) {
        this.status = '清除记录失败：' + this.errorText(err);
        this.emit(true);
        return false;
      }
    }
  }

  // ---------- Floating panel ----------

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }
    .wrap { width: 356px; max-height: calc(100vh - 32px); overflow: auto; border-radius: 18px;
      background: linear-gradient(155deg, #102b3a 0%, #11212e 52%, #172237 100%); color: #e8f3f5;
      border: 1px solid rgba(130, 215, 224, .24); box-shadow: 0 16px 46px rgba(3, 14, 24, .38);
      font-size: 13px; line-height: 1.55; }
    .head { display: flex; align-items: center; gap: 10px; padding: 15px 16px 12px; }
    .mark { width: 34px; height: 34px; border-radius: 11px; display: grid; place-items: center; flex: 0 0 auto;
      color: #07262c; font-size: 17px; font-weight: 800; background: linear-gradient(145deg, #8be8df, #46b9cb); }
    .title { font-weight: 700; font-size: 14px; letter-spacing: .2px; }
    .sub { color: #92afb9; font-size: 11px; margin-top: 1px; }
    .head .grow { flex: 1; min-width: 0; }
    .iconbtn { border: 1px solid rgba(151, 204, 214, .25); background: rgba(255,255,255,.045); color: #c7dfe4;
      border-radius: 9px; width: 28px; height: 28px; cursor: pointer; font-size: 16px; line-height: 1; }
    .iconbtn:hover { background: rgba(255,255,255,.1); }
    .body { padding: 0 16px 15px; }
    .body[hidden] { display: none; }
    .statuscard { border-radius: 12px; padding: 11px 12px; background: rgba(120, 210, 222, .075);
      border: 1px solid rgba(125, 202, 215, .13); }
    .statusrow { display: flex; gap: 8px; align-items: flex-start; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #8cbdc7; margin-top: 5px; flex: 0 0 auto; }
    .dot.running, .dot.playing, .dot.fasting, .dot.thinking, .dot.answering, .dot.submitting, .dot.advancing { background: #5ee6c4; box-shadow: 0 0 0 3px rgba(94, 230, 196, .13); }
    .dot.fasting { background: #ffd166; box-shadow: 0 0 0 3px rgba(255, 209, 102, .16); }
    .dot.error, .dot.blocked { background: #ffb468; }
    .dot.done { background: #7ee787; }
    .status { color: #eaf7f8; font-weight: 500; overflow-wrap: anywhere; }
    .detail { color: #91b8c2; font-size: 11px; margin: 5px 0 0 16px; min-height: 1px; }
    .actions { display: flex; gap: 8px; margin: 12px 0 4px; }
    button.main { flex: 1; border: 0; border-radius: 11px; padding: 10px 12px; font-weight: 700; font-size: 13px; cursor: pointer;
      color: #062a30; background: linear-gradient(135deg, #91eee2, #55c7d5); transition: filter .15s, transform .1s; }
    button.main:hover { filter: brightness(1.07); }
    button.main:active { transform: translateY(1px); }
    button.main.stop { background: linear-gradient(135deg, #ffd5a3, #ffb075); color: #38210a; }
    button.ghost { border: 1px solid rgba(157, 207, 219, .25); background: rgba(255,255,255,.035); color: #c3dce2;
      border-radius: 11px; padding: 10px 11px; font-size: 12px; cursor: pointer; }
    button.ghost:hover { background: rgba(255,255,255,.085); }
    details { margin-top: 10px; border-top: 1px solid rgba(157, 207, 219, .12); padding-top: 10px; }
    summary { cursor: pointer; color: #b7d7df; font-size: 12px; user-select: none; }
    label { display: block; color: #9dbbc5; font-size: 11px; margin-top: 9px; }
    input, select { display: block; width: 100%; margin-top: 4px; border-radius: 8px; border: 1px solid rgba(156, 206, 217, .2);
      background: rgba(4, 17, 26, .6); color: #e4f1f4; padding: 7px 9px; font-size: 12px; outline: none; }
    input:focus, select:focus { border-color: #63c9d5; box-shadow: 0 0 0 2px rgba(99, 201, 213, .13); }
    .row { display: flex; gap: 9px; }
    .row > div { flex: 1; min-width: 0; }
    .checks { display: flex; align-items: center; gap: 6px; margin-top: 10px; color: #b6d4dc; font-size: 12px; }
    .checks input { display: inline; width: auto; margin: 0; accent-color: #55c7d5; }
    .fastcheck { align-items: flex-start; color: #ffcc8f; margin-top: 9px; line-height: 1.45; }
    .fastcheck input { margin-top: 2px; }
    .save { width: 100%; margin-top: 11px; }
    .hint { color: #7694a0; font-size: 10.5px; margin-top: 7px; line-height: 1.5; }
    .logs { margin-top: 10px; border-top: 1px solid rgba(157, 207, 219, .12); padding-top: 8px; }
    .logs > summary { color: #9ab8c2; font-size: 11px; letter-spacing: .3px; }
    .logs > summary span { color: #6d929e; font-size: 10.5px; margin-left: 4px; }
    .log { color: #9bb9c2; font-size: 10.5px; white-space: normal; overflow-wrap: anywhere; margin-top: 3px; }
    .log b { color: #6d929e; font-weight: 400; margin-right: 5px; font-variant-numeric: tabular-nums; }
    .diag { margin-top: 10px; border-top: 1px solid rgba(157, 207, 219, .12); padding-top: 8px; }
    .diagTitle { color: #9ab8c2; font-size: 11px; letter-spacing: .3px; margin-bottom: 6px; }
    .diagTitle span { color: #6d929e; font-size: 10.5px; }
    .diagActions { display: flex; gap: 6px; }
    button.mini { flex: 1; padding: 7px 5px; font-size: 11px; white-space: nowrap; }
    .notice { color: #ffcc8f; font-size: 11px; margin-top: 7px; min-height: 0; }
  `;

  function createPanel(engine) {
    if (typeof document === 'undefined') return;
    if (document.getElementById('hust-smartcourse-auto-host')) return;
    const host = document.createElement('div');
    host.id = 'hust-smartcourse-auto-host';
    host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483000;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = [
      '<div class="head">',
      '  <div class="mark">智</div>',
      '  <div class="grow"><div class="title">HUST SmartCourse 自动学习</div><div class="sub">仅限指定课程平台 · v' + VERSION + '</div></div>',
      '  <button class="iconbtn" id="toggle" title="收起/展开" aria-label="收起或展开面板">−</button>',
      '</div>',
      '<div class="body" id="body">',
      '  <div class="statuscard"><div class="statusrow"><span class="dot" id="dot"></span><div class="status" id="status" role="status" aria-live="polite"></div></div><div class="detail" id="detail"></div></div>',
      '  <div class="actions"><button class="main" id="start">开始自动学习</button><button class="ghost" id="clear">清除本题提交记录</button></div>',
      '  <div class="notice" id="notice"></div>',
      '  <details id="settings"><summary>接口与播放设置</summary>',
      '    <label>Chat Completions API 完整地址<input id="endpoint" type="url" spellcheck="false" autocomplete="off"></label>',
      '    <div class="row"><div><label>模型<input id="model" type="text" spellcheck="false" autocomplete="off"></label></div><div><label>API Key（仅保存到本机）<input id="apikey" type="password" spellcheck="false" autocomplete="off"></label></div></div>',
      '    <div class="row"><div><label>视频倍速（使用平台支持的值）<select id="rate"><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select></label></div><div><label>&nbsp;</label><label class="checks"><input id="mute" type="checkbox">静音播放</label></div></div>',
      '    <label class="checks fastcheck"><input id="fastVideo" type="checkbox">秒刷模式（可选，视频不实际播放，不产生学习时长）</label>',
      '    <label class="checks searchcheck"><input id="webSearch" type="checkbox">联网搜索（DeepSeek 官方接口，按需检索核验）</label>',
      '    <button class="ghost save" id="save">保存设置</button>',
      '    <div class="hint">Key 仅存储在油猴脚本的本地存储，不会写入日志。请使用你有权访问的 AI 服务。联网搜索默认开启，仅支持 DeepSeek 官方接口（api.deepseek.com）的 deepseek-flash 模型；是否实际检索由模型按需决定，接口不支持或请求失败时仍会按普通 AI 错误暂停，可关闭后改用兼容接口。默认仍是真实播放；开启“秒刷模式”后会尝试模拟视频结束并调用平台完成回调，不保证平台确认，也不代表已真实学习。是否可用取决于账号和平台规则；遇验证码、人脸识别或平台异常弹窗会暂停。</div>',
      '  </details>',
      '  <details class="logs" id="runLog"><summary>运行记录<span id="logCount"></span></summary><div id="logs"></div></details>',
      '  <div class="diag"><div class="diagTitle">诊断日志 <span id="diagCount"></span></div>',
      '    <div class="diagActions"><button class="ghost mini" id="copyDiag">复制诊断日志</button><button class="ghost mini" id="downloadDiag">下载诊断日志</button><button class="ghost mini" id="clearDiag">清空</button></div>',
      '    <div class="hint">超时后先复制或下载日志。记录答题阶段、AI 接口状态、提交确认框及平台判分；不含 API Key。</div>',
      '  </div>',
      '</div>'
    ].join('\n');
    wrap.querySelector('#settings').open = !engine.hasApiKey();
    shadow.append(style, wrap);
    document.documentElement.appendChild(host);
    const $ = id => wrap.querySelector('#' + id);
    const endpoint = $('endpoint');
    const model = $('model');
    const apikey = $('apikey');
    const rate = $('rate');
    const mute = $('mute');
    const fastVideo = $('fastVideo');
    const webSearch = $('webSearch');
    const status = $('status');
    const detail = $('detail');
    const dot = $('dot');
    const logs = $('logs');
    const logCount = $('logCount');
    const notice = $('notice');
    const startBtn = $('start');
    const diagCount = $('diagCount');
    const labels = {
      idle: '就绪', running: '运行中', playing: '播放中', fasting: '秒刷中', thinking: 'AI 答题', answering: '填答中',
      submitting: '提交中', advancing: '切换中', paused: '已暂停', blocked: '需要处理',
      error: '已停止', done: '已完成'
    };

    function fillConfig(cfg) {
      endpoint.value = cfg.endpoint;
      model.value = cfg.model;
      rate.value = String(cfg.rate);
      mute.checked = Boolean(cfg.mute);
      fastVideo.checked = cfg.fastVideo === true;
      webSearch.checked = cfg.webSearch === true;
      apikey.value = '';
      apikey.placeholder = cfg.hasApiKey ? '已保存；留空表示不修改' : '填入 API Key';
    }

    function saveSettings(showNotice) {
      try {
        const input = {
          endpoint: endpoint.value,
          model: model.value,
          rate: Number(rate.value),
          mute: mute.checked,
          fastVideo: fastVideo.checked,
          webSearch: webSearch.checked
        };
        if (apikey.value.trim()) input.apiKey = apikey.value.trim();
        const saved = engine.updateConfig(input);
        fillConfig(saved);
        notice.textContent = showNotice === false ? '' : '设置已保存到本机。';
        return true;
      } catch (err) {
        notice.textContent = err && err.message ? err.message : String(err);
        return false;
      }
    }

    function render(state) {
      status.textContent = state.status;
      detail.textContent = state.detail || '';
      dot.className = 'dot ' + state.phase;
      startBtn.textContent = state.running ? '暂停' : (state.phase === 'done' ? '已全部完成' : '开始自动学习');
      startBtn.classList.toggle('stop', state.running);
      startBtn.disabled = state.phase === 'done';
      logs.textContent = '';
      diagCount.textContent = '（' + state.diagnosticCount + ' 条）';
      const recent = state.logs.slice(-7);
      logCount.textContent = state.logs.length ? '（显示最近 ' + recent.length + ' 条 / 共 ' + state.logs.length + ' 条）' : '（暂无）';
      for (const entry of recent) {
        const row = document.createElement('div');
        row.className = 'log';
        const time = document.createElement('b');
        try { time.textContent = new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
        catch (_) { time.textContent = '--:--:--'; }
        const text = document.createElement('span');
        text.textContent = entry.text;
        row.append(time, text);
        logs.appendChild(row);
      }
    }

    startBtn.addEventListener('click', () => {
      notice.textContent = '';
      if (engine.running) {
        engine.pause('已暂停。点击“开始自动学习”可继续未完成的任务。', 'paused');
        return;
      }
      if (!saveSettings(false)) return;
      try {
        if (!engine.start()) notice.textContent = engine.status;
      } catch (err) {
        notice.textContent = err && err.message ? err.message : String(err);
      }
    });
    $('save').addEventListener('click', () => saveSettings(true));
    webSearch.addEventListener('change', () => {
      if (webSearch.checked && model.value.trim() === 'deepseek-chat') model.value = 'deepseek-flash';
    });
    $('copyDiag').addEventListener('click', async () => {
      try {
        const text = engine.exportDiagnostics();
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        } else {
          const area = document.createElement('textarea');
          area.value = text;
          area.style.cssText = 'position:fixed;left:-9999px;top:0;';
          document.body.appendChild(area);
          area.select();
          const copied = document.execCommand('copy');
          area.remove();
          if (!copied) throw new Error('浏览器不允许直接写入剪贴板');
        }
        notice.textContent = '诊断日志已复制。请只发给可信的人；其中不含 API Key 或完整 Cookie。';
      } catch (err) {
        notice.textContent = '复制失败：' + cleanText(err && err.message || err) + '。请改用“下载诊断日志”。';
      }
    });
    $('downloadDiag').addEventListener('click', () => {
      try {
        const text = engine.exportDiagnostics();
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = safeDiagnosticFilename(Date.now());
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }, 2000);
        notice.textContent = '已请求下载诊断日志：' + link.download;
      } catch (err) {
        notice.textContent = '下载失败：' + cleanText(err && err.message || err) + '。请改用“复制诊断日志”。';
      }
    });
    $('clearDiag').addEventListener('click', () => {
      if (!engine.diagnostics.length) {
        notice.textContent = '当前没有诊断日志可清空。';
        return;
      }
      engine.clearDiagnostics();
      notice.textContent = '本地诊断日志已清空。';
    });
    $('clear').addEventListener('click', () => {
      const ok = engine.clearCurrentRecord();
      notice.textContent = ok ? '已清除本题的本地提交记录；平台上的提交/成绩未被修改。' : '';
    });
    $('toggle').addEventListener('click', () => {
      const body = $('body');
      body.hidden = !body.hidden;
      $('toggle').textContent = body.hidden ? '+' : '−';
    });
    fillConfig(publicConfig(engine.cfg));
    engine.onChange(render);
    render(engine.snapshot());
  }

  function bootstrap() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    try {
      if (window.top !== window.self) return;
    } catch (_) { return; }
    if (!isTargetLocation(window.location)) return;
    if (document.getElementById('hust-smartcourse-auto-host')) return;

    // Optional, narrowly-scoped world bridge: if a companion page-context script posts an alert,
    // treat it exactly like the optional alert hook and pause rather than bypassing it.
    window.addEventListener('message', event => {
      if (event.source !== window || !event.data || event.data.__hustSmartCourseAuto !== 1) return;
      if (typeof engine !== 'undefined' && engine.running) {
        const jobid = engine.busyJobId || '';
        let snapshot = null;
        try { if (jobid) snapshot = engine.collectQuizDiagnostics(jobid); } catch (_) { snapshot = null; }
        engine.pause('平台弹窗：' + cleanText(event.data.message || '未知提示'), 'blocked', {
          level: 'error', code: 'NATIVE_ALERT', jobid, data: { alertText: cleanText(event.data.message || ''), snapshot }
        });
      }
    });

    const engine = new AutoStudyEngine({
      getValue: readGmValue,
      setValue: writeGmValue,
      request: browserRequest,
      sleep,
      now: () => Date.now(),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: id => clearInterval(id),
      getTopDocument: () => document,
      getTopWindow: () => window,
      getLocation: () => window.location
    });
    try { engine.hookWindow(window); } catch (_) { /* ignore */ }
    createPanel(engine);
    if (engine.shouldResume) {
      setTimeout(() => {
        try {
          if (!engine.resumeAfterNavigation()) {
            engine.setResumeIntent(false);
          }
        } catch (err) {
          engine.setResumeIntent(false);
          engine.phase = 'error';
          engine.status = '自动继续失败：' + cleanText(err && err.message || err);
          engine.emit(true);
        }
      }, 400);
    }
  }

  const exported = {
    VERSION,
    DEFAULT_CONFIG,
    CONFIG_KEY,
    LEDGER_KEY,
    RESUME_KEY,
    DIAGNOSTICS_KEY,
    redactDiagnosticText,
    formatDiagnosticLog,
    safeDiagnosticFilename,
    cleanText,
    UserFacingError,
    isTargetLocation,
    isDeepSeekOfficialEndpoint,
    normalizeConfig,
    publicConfig,
    buildMessages,
    buildChatRequestBody,
    extractSearchUsage,
    normalizeRequestReply,
    browserRequest,
    parseModelOutput,
    safeFrameDocument,
    collectDocuments,
    findWorkDocument,
    findVideo,
    pageWindowOf,
    videoJsPlayerFor,
    triggerFastVideo,
    restoreFastVideoPatch,
    cancelFastVideoPatch,
    fastVideoPageBridge,
    getTasks,
    readTask,
    findTaskByJob,
    extractQuestions,
    applyAnswers,
    verifyFillAnswers,
    currentSelected,
    normalizeAnswerString,
    getFormSignature,
    isElementVisible,
    detectHumanCheck,
    AutoStudyEngine,
    createPanel
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    bootstrap();
  }
})();
