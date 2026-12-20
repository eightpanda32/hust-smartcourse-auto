'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const lib = require('../src/hust-smartcourse-auto.user.js');

const DEFS = [
  {
    qid: '101', type: 0, label: '单选题', stem: '第一道单选题', handler: 'single',
    options: ['选项甲', '选项乙', '选项丙', '选项丁']
  },
  {
    qid: '102', type: 1, label: '多选题', stem: '第二道多选题', handler: 'multi',
    options: ['多选甲', '多选乙', '多选丙', '多选丁']
  },
  {
    qid: '103', type: 3, label: '判断题', stem: '第三道判断题', handler: 'single',
    options: ['正确', '错误']
  }
];

test('版本一致性：油猴清单、运行时常量与包版本相同', () => {
  const here = __dirname;
  const source = fs.readFileSync(require.resolve('../src/hust-smartcourse-auto.user.js'), 'utf8');
  const header = source.match(/^\/\/ @version\s+(\S+)/m);
  const pkg = JSON.parse(fs.readFileSync(require.resolve('../package.json'), 'utf8'));
  assert.ok(header, '缺少 @version 元数据');
  assert.equal(header[1], lib.VERSION, '油猴 @version 与脚本 VERSION 不一致');
  assert.equal(pkg.version, lib.VERSION, 'package.json 版本与脚本 VERSION 不一致');
});

function quizHtml(defs) {
  return '<form id="form1">' + defs.map(d => {
    const opts = d.options.map((text, i) => {
      const letter = String.fromCharCode(65 + i);
      const spanClass = d.handler === 'multi' ? 'num_option_dx' : 'num_option';
      const handler = d.handler === 'multi' ? 'addMultipleChoice(this);' : 'addChoice(this);';
      // 超星判断题的界面标号是 A/B，但原生 addChoice 写入隐藏字段的值是 true/false。
      const nativeValue = d.type === 3 ? (i === 0 ? 'true' : 'false') : letter;
      return '<li class="font-cxsecret before-after choice' + d.qid + '" onclick="' + handler + '" qid="' + d.qid + '" qtype="' + d.type + '" role="' + (d.handler === 'multi' ? 'checkbox' : 'radio') + '" aria-label="' + letter + ' ' + text + '" aria-checked="false">' +
        '<span class="' + spanClass + '" data="' + nativeValue + '">' + letter + '</span>' +
        '<a class="after">' + letter + '. ' + text + '</a></li>';
    }).join('');
    return '<div class="TiMu" role="listitem"><div class="Zy_TItle"><i class="fontLabel">【' + d.label + '】' + d.stem + '（2.0分）</i></div>' +
      '<ul class="Zy_ulTop">' + opts + '</ul>' +
      '<input type="hidden" id="answertype' + d.qid + '" value="' + d.type + '">' +
      '<input type="hidden" id="answer' + d.qid + '" value=""></div>';
  }).join('') + '<a class="btnSubmit" href="javascript:void(0)">提交</a></form>';
}

function createQuiz(html, defs) {
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>', { runScripts: 'outside-only' });
  const { window } = dom;
  const doc = window.document;
  // Inline handlers are present for extraction; real behavior is installed below with the same class protocol as the platform.
  window.addChoice = function () {};
  window.addMultipleChoice = function () {};
  function choiceClicked(li) {
    const qid = li.getAttribute('qid');
    const def = defs.find(d => d.qid === qid);
    const all = [...doc.querySelectorAll('li.choice' + qid)];
    if (def.handler === 'multi') {
      const label = li.querySelector('.num_option_dx');
      const was = label.classList.contains('check_answer_dx');
      label.classList.toggle('check_answer_dx', !was);
      li.setAttribute('aria-checked', String(!was));
      li.setAttribute('aria-pressed', String(!was));
      doc.getElementById('answer' + qid).value = all
        .filter(item => item.querySelector('.num_option_dx').classList.contains('check_answer_dx'))
        .map(item => item.querySelector('.num_option_dx').getAttribute('data')).join('');
    } else {
      const label = li.querySelector('.num_option');
      const was = label.classList.contains('check_answer');
      for (const item of all) {
        item.querySelector('.num_option').classList.remove('check_answer');
        item.setAttribute('aria-checked', 'false');
        item.setAttribute('aria-pressed', 'false');
      }
      if (!was) {
        label.classList.add('check_answer');
        li.setAttribute('aria-checked', 'true');
        li.setAttribute('aria-pressed', 'true');
      }
      doc.getElementById('answer' + qid).value = all
        .filter(item => item.querySelector('.num_option').classList.contains('check_answer'))
        .map(item => item.querySelector('.num_option').getAttribute('data')).join('');
    }
  }
  for (const li of doc.querySelectorAll('li[qid]')) {
    li.addEventListener('click', () => choiceClicked(li));
  }
  return { dom, window, doc };
}

function realOfflineWorkFile() {
  const file = process.env.HUST_OFFLINE_WORK_HTML || '';
  return file && fs.existsSync(file) ? file : '';
}

test('目标站点和配置校验只允许指定 HTTPS 学习页，且倍速受平台范围限制', () => {
  assert.equal(lib.isTargetLocation(new URL('https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/studentstudy?chapterId=1')), true);
  assert.equal(lib.isTargetLocation(new URL('http://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/')), false);
  assert.equal(lib.isTargetLocation(new URL('https://evil.example/mooc-smartcourse/mycourse/')), false);
  assert.equal(lib.isTargetLocation(new URL('https://smartcourse.hust.edu.cn/other')), false);
  const cfg = lib.normalizeConfig({ endpoint: ' https://example.test/v1/chat/completions ', model: ' m ', rate: 9, maxTokens: 99999, mute: false, apiKey: ' sk-test ' });
  assert.equal(cfg.endpoint, 'https://example.test/v1/chat/completions');
  assert.equal(cfg.model, 'm');
  assert.equal(cfg.rate, 2);
  assert.equal(cfg.maxTokens, 8192);
  assert.equal(cfg.mute, false);
  assert.equal(cfg.apiKey, 'sk-test');
  assert.throws(() => lib.normalizeConfig({ endpoint: 'not a url' }), /URL/);
  const shown = lib.publicConfig(cfg);
  assert.equal('apiKey' in shown, false);
  assert.equal(shown.hasApiKey, true);
});

test('联网搜索配置：官方模型默认开启，旧配置迁移，非官方或不兼容模型拒绝', () => {
  const fresh = lib.normalizeConfig({});
  assert.equal(fresh.endpoint, 'https://api.deepseek.com/chat/completions');
  assert.equal(fresh.model, 'deepseek-flash');
  assert.equal(fresh.webSearch, true);

  const legacy = lib.normalizeConfig({ endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' });
  assert.equal(legacy.model, 'deepseek-flash');
  assert.equal(legacy.webSearch, true);
  const explicitOff = lib.normalizeConfig({ endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', webSearch: false });
  assert.equal(explicitOff.model, 'deepseek-chat');
  assert.equal(explicitOff.webSearch, false);
  const custom = lib.normalizeConfig({ endpoint: 'https://example.test/v1/chat/completions', model: 'm' });
  assert.equal(custom.model, 'm');
  assert.equal(custom.webSearch, false);

  assert.equal(lib.isDeepSeekOfficialEndpoint('https://api.deepseek.com/chat/completions'), true);
  assert.equal(lib.isDeepSeekOfficialEndpoint('http://api.deepseek.com/chat/completions'), false);
  assert.equal(lib.isDeepSeekOfficialEndpoint('https://api.deepseek.com:8443/chat/completions'), false);
  assert.equal(lib.isDeepSeekOfficialEndpoint('https://api.deepseek.com.evil.test/chat/completions'), false);
  assert.throws(() => lib.normalizeConfig({ endpoint: 'https://example.test/v1/chat/completions', model: 'deepseek-flash', webSearch: true }),
    err => err.code === 'CONFIG' && /仅支持 DeepSeek 官方/.test(err.message));
  assert.throws(() => lib.normalizeConfig({ model: 'deepseek-v4-pro', webSearch: true }),
    err => err.code === 'CONFIG' && /deepseek-flash/.test(err.message));
});

test('联网搜索请求：仅开启时携带原生工具并关闭思考，回答提示按需联网核验', () => {
  const searchCfg = lib.normalizeConfig({ apiKey: 'sk-test' });
  const messages = lib.buildMessages([], null, null, { webSearch: true });
  assert.match(messages[0].content, /联网搜索/);
  assert.match(messages[0].content, /只输出一个合法 JSON/);
  assert.doesNotMatch(lib.buildMessages([], null, null, { webSearch: false })[0].content, /联网搜索/);

  const body = lib.buildChatRequestBody(searchCfg, messages);
  assert.equal(body.model, 'deepseek-flash');
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }]);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal('temperature' in body, false);
  assert.equal(body.stream, false);
  assert.equal('response_format' in body, false);

  const plainCfg = lib.normalizeConfig({ endpoint: 'https://example.test/v1/chat/completions', model: 'm' });
  const plain = lib.buildChatRequestBody(plainCfg, messages);
  assert.equal(plain.temperature, 0);
  assert.equal('tools' in plain, false);
  assert.equal('thinking' in plain, false);
  assert.deepEqual(lib.extractSearchUsage({}), { searchRequests: 0, fetchRequests: 0, imageSearchRequests: 0 });
  assert.deepEqual(lib.extractSearchUsage({ usage: { server_tool_use: { tool_search: 2, tool_fetch: '1', tool_image_search: 3 } } }),
    { searchRequests: 2, fetchRequests: 1, imageSearchRequests: 3 });
});

test('联网搜索响应：保留最终 JSON，返回内容并记录官方搜索调用统计', async () => {
  const cfg = lib.normalizeConfig({ apiKey: 'sk-test', webSearch: true });
  const messages = lib.buildMessages([], null, null, { webSearch: true });
  const previous = global.GM_xmlhttpRequest;
  let captured = null;
  global.GM_xmlhttpRequest = options => {
    captured = options;
    options.onload({
      status: 200, statusText: 'OK',
      responseHeaders: 'content-type: application/json\r\nx-request-id: req-search-123',
      responseText: JSON.stringify({
        model: 'deepseek-flash',
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant', content: '{"answers":[]}', reasoning_content: '', annotation_count: 999,
            annotations: [{ type: 'url_citation' }], server_tool_calls: [{ id: 's1', type: 'web_search' }]
          }
        }],
        usage: { prompt_tokens: 20, completion_tokens: 5, server_tool_use: { tool_search: 2, tool_fetch: 1 } }
      })
    });
  };
  try {
    const result = await lib.browserRequest(cfg, messages);
    assert.equal(result.content, '{"answers":[]}');
    assert.equal(result.meta.httpStatus, 200);
    assert.equal(result.meta.requestId, 'req-search-123');
    assert.equal(result.meta.gatewayModel, 'deepseek-flash');
    assert.equal(result.meta.finishReason, 'stop');
    assert.equal(result.meta.searchRequests, 2);
    assert.equal(result.meta.fetchRequests, 1);
    assert.equal(result.meta.serverToolCallCount, 1);
    assert.equal(result.meta.annotationCount, 1);
    const sent = JSON.parse(captured.data);
    assert.deepEqual(sent.tools, [{ type: 'deepseek_web_search' }]);
    assert.deepEqual(sent.thinking, { type: 'disabled' });
    assert.equal(captured.url, cfg.endpoint);
    assert.deepEqual(lib.normalizeRequestReply('旧适配器的纯文本'), { content: '旧适配器的纯文本', meta: {} });
  } finally {
    if (previous === undefined) delete global.GM_xmlhttpRequest;
    else global.GM_xmlhttpRequest = previous;
  }
});

test('AI 输出解析接受纯 JSON、代码围栏和附加说明，并校验题型与选项', () => {
  const { doc } = createQuiz(quizHtml(DEFS), DEFS);
  const questions = lib.extractQuestions(doc);
  const valid = {
    answers: [
      { id: '101', choices: ['B'] },
      { id: '102', choices: ['C', 'A'] },
      { id: '103', choices: 'A' }
    ]
  };
  for (const raw of [JSON.stringify(valid), '```json\n' + JSON.stringify(valid) + '\n```', '答案如下：\n' + JSON.stringify(valid) + '\n以上。']) {
    const parsed = lib.parseModelOutput(raw, questions);
    assert.deepEqual(parsed.get('101'), ['B']);
    assert.deepEqual(parsed.get('102'), ['A', 'C']);
    assert.deepEqual(parsed.get('103'), ['A']);
  }
  assert.throws(() => lib.parseModelOutput('not json', questions), /有效 JSON/);
  assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: valid.answers.slice(0, 2) }), questions), /漏答/);
  assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: [
    { id: '101', choices: ['A', 'B'] }, { id: '102', choices: ['A'] }, { id: '103', choices: ['A'] }
  ] }), questions), /单选/);
  assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: [
    { id: '101', choices: ['B'] }, { id: '102', choices: ['Z'] }, { id: '103', choices: ['A'] }
  ] }), questions), /不在选项范围/);
  const correction = lib.buildMessages(questions, '{bad}', '缺少 JSON');
  assert.equal(correction.length, 4);
  assert.equal(correction[2].role, 'assistant');
  assert.match(correction[3].content, /格式校验/);
  const payload = JSON.parse(correction[1].content.slice(correction[1].content.indexOf('[')));
  assert.equal(payload.length, 3);
  assert.equal(payload[1].type, '多选题');
  assert.equal(payload[0].options[0].text, '选项甲');
});

test('按真实页面字段提取单选、多选、判断，并拒绝未知题型', () => {
  const { doc } = createQuiz(quizHtml(DEFS), DEFS);
  const questions = lib.extractQuestions(doc);
  assert.equal(questions.length, 3);
  assert.deepEqual(questions.map(q => q.kind), ['single', 'multi', 'single']);
  assert.deepEqual(questions.map(q => q.qid), ['101', '102', '103']);
  assert.equal(questions[0].stem, '第一道单选题');
  assert.deepEqual(questions[1].options.map(o => o.text), ['多选甲', '多选乙', '多选丙', '多选丁']);
  assert.deepEqual(questions[2].options.map(o => o.letter), ['A', 'B']);
  const bad = createQuiz(quizHtml([{ qid: '201', type: 4, label: '简答题', stem: '主观题', handler: 'single', options: ['甲', '乙'] }]), [{ qid: '201', handler: 'single' }]);
  assert.equal(lib.extractQuestions(bad.doc)[0].kind, 'unsupported');
  const badHandler = createQuiz(quizHtml([{ qid: '202', type: 0, label: '单选题', stem: '协议不一致', handler: 'multi', options: ['甲', '乙'] }]), [{ qid: '202', handler: 'multi' }]);
  assert.equal(lib.extractQuestions(badHandler.doc)[0].kind, 'unsupported');
});

test('检测到 font-cxsecret 加密字体实际生效时，在请求 AI 前停止', () => {
  const { doc } = createQuiz(quizHtml([DEFS[0]]), [DEFS[0]]);
  const style = doc.createElement('style');
  style.textContent = '.font-cxsecret { font-family: "font-cxsecret"; }';
  doc.head.appendChild(style);
  assert.throws(() => lib.extractQuestions(doc), err =>
    err.code === 'QUIZ_ENCRYPTED_FONT' && /未填答、未提交/.test(err.message));
});

test('填答使用页面原生点击，更新选项与隐藏字段；会纠正初始错误选择', () => {
  const { window, doc } = createQuiz(quizHtml(DEFS), DEFS);
  const questions = lib.extractQuestions(doc);
  // Simulate a user/earlier attempt having left A selected on the first single-choice question.
  doc.querySelector('li.choice101 .num_option[data="A"]').click();
  assert.equal(doc.getElementById('answer101').value, 'A');
  const answers = new Map([['101', ['B']], ['102', ['A', 'C']], ['103', ['B']]]);
  lib.applyAnswers(doc, questions, answers);
  assert.equal(doc.getElementById('answer101').value, 'B');
  assert.equal(lib.normalizeAnswerString(doc.getElementById('answer102').value), 'AC');
  assert.equal(doc.getElementById('answer103').value, 'false');
  assert.deepEqual(lib.currentSelected(questions[1]), ['A', 'C']);
  assert.equal(doc.querySelectorAll('.check_answer').length, 2);
  assert.equal(doc.querySelectorAll('.check_answer_dx').length, 2);
  // Applying the same map is idempotent and must not toggle any option off.
  lib.applyAnswers(doc, questions, answers);
  assert.equal(doc.getElementById('answer102').value, 'AC');
  // A corrupted hidden field must be detected instead of silently submitting.
  doc.getElementById('answer103').value = '';
  assert.throws(() => lib.applyAnswers(doc, questions, answers), /填答校验未通过/);
});

test('真实判断题语义：A/B 对应 true/false，不把 FALSE 当字母串排序成 AEFLS', () => {
  const judgeDefs = [DEFS[2]];
  const { doc } = createQuiz(quizHtml(judgeDefs), judgeDefs);
  const questions = lib.extractQuestions(doc);
  assert.deepEqual(questions[0].options.map(o => ({ letter: o.letter, text: o.text, nativeValue: o.nativeValue })), [
    { letter: 'A', text: '正确', nativeValue: 'true' },
    { letter: 'B', text: '错误', nativeValue: 'false' }
  ]);
  const answers = new Map([['103', ['B']]]);
  lib.applyAnswers(doc, questions, answers);
  assert.equal(doc.getElementById('answer103').value, 'false');
  assert.deepEqual(lib.currentSelected(questions[0]), ['B']);
  // 再次执行不能把已选的 B 反选；重新提取题目后也应保持同样的判定。
  lib.applyAnswers(doc, lib.extractQuestions(doc), answers);
  assert.equal(doc.getElementById('answer103').value, 'false');
  assert.deepEqual(lib.currentSelected(questions[0]), ['B']);
  // A（对）对应的隐藏值同样是原生 true，而不是界面字母 A。
  lib.applyAnswers(doc, lib.extractQuestions(doc), new Map([['103', ['A']]]));
  assert.equal(doc.getElementById('answer103').value, 'true');
  // 如果选项与隐藏值不一致，保留原始值供诊断，不再显示误排序后的 AEFLS。
  doc.getElementById('answer103').value = 'false';
  assert.throws(
    () => lib.applyAnswers(doc, lib.extractQuestions(doc), new Map([['103', ['A']]])),
    err => err.code === 'QUIZ_FILL' &&
      /页面答案为“false”，期望“true”/.test(err.message) &&
      err.details.phase === 'verify-choice' &&
      err.details.qid === '103' &&
      err.details.typeCode === 3 &&
      err.details.hiddenOk === false
  );
});

test('可选真实答题快照：提取题目的题干/选项，并用原站 addChoice 完成填答', t => {
  const file = realOfflineWorkFile();
  if (!file) {
    t.skip('未找到离线 work.html，跳过真实快照回归。');
    return;
  }
  const raw = fs.readFileSync(file, 'utf8');
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM(raw, { url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/work/reportwork', runScripts: 'outside-only' });
  const { window } = dom;
  const doc = window.document;
  const $ = require('jquery')(window);
  window.$ = window.jQuery = $;
  const start = raw.indexOf('function addChoice(obj)');
  const end = raw.indexOf('function loadEditorAnswerd(', start);
  assert.ok(start > 0 && end > start, '真实快照应包含原站 addChoice/addMultipleChoice');
  window.eval(raw.slice(start, end));
  const questions = lib.extractQuestions(doc);
  assert.ok(questions.length > 0);
  const singles = questions.filter(q => q.kind === 'single');
  assert.ok(singles.length > 0);
  assert.ok(singles.every(q => q.options.length === 4));
  const first = singles[0];
  assert.ok(first.qid && first.stem);
  assert.deepEqual(first.options.map(o => o.letter), ['A', 'B', 'C', 'D']);
  assert.ok(first.options.every(o => o.text));
  // The saved snapshot has inline handlers disabled by outside-only mode; attach the original handler to each option.
  for (const li of doc.querySelectorAll('li[qid]')) {
    li.removeAttribute('onclick');
    li.addEventListener('click', () => window.addChoice(li));
  }
  // Leave a wrong option selected first, then make sure applyAnswers toggles it off and picks the desired option.
  const firstChoice = first.options[0].letter;
  doc.querySelector('li[qid="' + first.qid + '"] .num_option[data="' + firstChoice + '"]').click();
  assert.equal(doc.getElementById('answer' + first.qid).value, firstChoice);
  const desired = new Map(singles.map(q => [q.qid, [q.options[q.options.length - 1].letter]]));
  lib.applyAnswers(doc, singles, desired);
  assert.equal(doc.getElementById('answer' + first.qid).value, desired.get(first.qid)[0]);
  for (const q of singles) {
    const got = doc.getElementById('answer' + q.qid).value;
    assert.equal(got, desired.get(q.qid).join(''));
  }

  // The saved page is a single-choice exam, but it ships the genuine multi-choice handler too.
  // Exercise our generic filler against that unchanged handler and the platform's span-based markup.
  const multiHtml = '<!doctype html><html><body><form id="form1"><div class="TiMu">' +
    '<div class="Zy_TItle"><i class="fontLabel">【多选题】真实多选题处理器回归（2.0分）</i></div><ul>' +
    ['A', 'B', 'C', 'D'].map((l, i) => '<li class="font-cxsecret before-after" onclick="addMultipleChoice(this);" qid="902" qtype="1" aria-checked="false">' +
      '<span class="num_option_dx choice902" data="' + l + '">' + l + '</span><a class="after">' + l + '. 多选' + (i + 1) + '</a></li>').join('') +
    '</ul><input type="hidden" id="answertype902" value="1"><input type="hidden" id="answer902" value=""></div>' +
    '<a class="btnSubmit">提交</a></form></body></html>';
  const multiDom = new JSDOM(multiHtml, { url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/work/reportwork', runScripts: 'outside-only' });
  const mwin = multiDom.window;
  const mdoc = mwin.document;
  mwin.$ = mwin.jQuery = require('jquery')(mwin);
  mwin.eval(raw.slice(start, end));
  const mquestions = lib.extractQuestions(mdoc);
  assert.equal(mquestions[0].kind, 'multi');
  for (const li of mdoc.querySelectorAll('li[qid]')) {
    li.removeAttribute('onclick');
    li.addEventListener('click', () => mwin.addMultipleChoice(li));
  }
  mdoc.querySelector('li[qid="902"] .num_option_dx[data="B"]').click();
  lib.applyAnswers(mdoc, mquestions, new Map([['902', ['C', 'A']]]));
  assert.equal(lib.normalizeAnswerString(mdoc.getElementById('answer902').value), 'AC');
  assert.deepEqual(lib.currentSelected(mquestions[0]), ['A', 'C']);
  lib.applyAnswers(mdoc, mquestions, new Map([['902', ['A', 'C']]]));
  assert.equal(lib.normalizeAnswerString(mdoc.getElementById('answer902').value), 'AC');
  assert.equal(mdoc.querySelectorAll('.num_option_dx.check_answer_dx').length, 2);
});

function createEngineHarness(options) {
  const opts = options || {};
  const dom = new JSDOM('<!doctype html><html><body>' +
    '<input type="hidden" id="curCourseId" value="17310000026254">' +
    '<div id="workpop" class="maskDiv" style="display:none"><p id="popcontent">确认提交？</p><a id="popok" href="javascript:void(0)">提交</a><a id="popno" href="javascript:void(0)">取消</a></div>' +
    '<button class="prev_next next" id="next">下一节</button>' +
    '</body></html>', {
    url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/studentstudy?chapterId=593298&courseId=17310000026254',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  const doc = window.document;
  const cardsFrame = doc.createElement('iframe');
  cardsFrame.id = 'iframe';
  doc.body.prepend(cardsFrame);
  const cardsDoc = cardsFrame.contentDocument;
  cardsDoc.body.innerHTML =
    '<div class="ans-attach-ct" id="videoTask"><div class="ans-job-icon ans-job-video"></div><iframe class="ans-attach-online ans-insertvideo-online" jobid="video-1"></iframe></div>' +
    '<div class="ans-attach-ct" id="quizTask"><div class="ans-job-icon"></div><iframe class="ans-attach-online" jobid="work-101"></iframe></div>';
  // The SPA can briefly keep the previous chapter's form iframe mounted. It must never be mistaken for the pending task.
  const staleFrame = cardsDoc.createElement('iframe');
  staleFrame.className = 'ans-attach-online stale-quiz';
  staleFrame.setAttribute('jobid', 'work-previous');
  cardsDoc.body.prepend(staleFrame);
  staleFrame.contentDocument.body.innerHTML = quizHtml([
    { qid: '999', type: 0, label: '单选题', stem: '上一章的旧题，绝不能被误交', handler: 'single', options: ['旧甲', '旧乙'] }
  ]);
  const videoFrame = cardsDoc.querySelector('iframe[jobid="video-1"]');
  videoFrame.contentDocument.body.innerHTML = '<video id="video_html5_api"></video>';
  const video = videoFrame.contentDocument.querySelector('video');
  const media = { paused: true, muted: false, playbackRate: 1, playCalls: 0, pauseCalls: 0, currentTime: 0, endedTriggers: 0 };
  Object.defineProperty(video, 'paused', { configurable: true, get: () => media.paused });
  video.play = () => {
    media.playCalls++;
    media.paused = false;
    // The real player reports playback completion to the parent and the platform adds the finished marker.
    if (opts.completeOnPlay !== false) cardsDoc.getElementById('videoTask').classList.add('ans-job-finished');
    return Promise.resolve();
  };
  video.pause = () => { media.pauseCalls++; media.paused = true; };
  const quizFrame = cardsDoc.querySelector('iframe[jobid="work-101"]');
  let quizDoc = quizFrame.contentDocument;
  let contentFrame = null;
  if (opts.nestedQuiz) {
    // Real learning-page hierarchy from the 2026-12-19 diagnostic log:
    // the work jobid iframe is only a wrapper; the actual form is inside
    // its child frame_content. Leave the wrapper without any quiz controls.
    quizDoc.body.innerHTML = '<script>function greenligth() { /* task wrapper */ }</script><div id="workWrapper"></div>';
    contentFrame = quizDoc.createElement('iframe');
    contentFrame.id = 'frame_content';
    contentFrame.name = 'frame_content';
    quizDoc.body.appendChild(contentFrame);
    quizDoc = contentFrame.contentDocument;
  }
  quizDoc.body.innerHTML = quizHtml(DEFS);
  // Install the same class-toggle behavior inside the nested frame.
  window.addChoice = function () {};
  window.addMultipleChoice = function () {};
  function nestedClick(li) {
    const qid = li.getAttribute('qid');
    const def = DEFS.find(d => d.qid === qid);
    const all = [...quizDoc.querySelectorAll('li.choice' + qid)];
    if (def.handler === 'multi') {
      const label = li.querySelector('.num_option_dx');
      const was = label.classList.contains('check_answer_dx');
      label.classList.toggle('check_answer_dx', !was);
      li.setAttribute('aria-checked', String(!was));
      quizDoc.getElementById('answer' + qid).value = all
        .filter(item => item.querySelector('.num_option_dx').classList.contains('check_answer_dx'))
        .map(item => item.querySelector('.num_option_dx').getAttribute('data')).join('');
    } else {
      const label = li.querySelector('.num_option');
      const was = label.classList.contains('check_answer');
      for (const item of all) {
        item.querySelector('.num_option').classList.remove('check_answer');
        item.setAttribute('aria-checked', 'false');
      }
      if (!was) {
        label.classList.add('check_answer');
        li.setAttribute('aria-checked', 'true');
      }
      quizDoc.getElementById('answer' + qid).value = all
        .filter(item => item.querySelector('.num_option').classList.contains('check_answer'))
        .map(item => item.querySelector('.num_option').getAttribute('data')).join('');
    }
  }
  for (const li of quizDoc.querySelectorAll('li[qid]')) {
    li.addEventListener('click', () => nestedClick(li));
  }
  // Verify that this fixture's event path does not double-toggle due to both inline and manual handlers.
  // With runScripts:'outside-only', inline handlers are inert; window.addChoice is only a placeholder for extraction.
  const counters = { submit: 0, confirm: 0, next: 0, cancel: 0, request: 0, afterConfirm: null };
  const submit = quizDoc.querySelector('.btnSubmit');
  const pop = doc.getElementById('workpop');
  const popok = doc.getElementById('popok');
  submit.addEventListener('click', () => {
    counters.submit++;
    // Native validation would reject empty answers; emulate that so the test catches premature submission.
    for (const d of DEFS) {
      if (!quizDoc.getElementById('answer' + d.qid).value) throw new Error('native submit saw unanswered question ' + d.qid);
    }
    pop.style.display = 'block';
  });
  popok.addEventListener('click', () => {
    counters.confirm++;
    pop.style.display = 'none';
    if (opts.lowScore) {
      doc.getElementById('popcontent').textContent = '很遗憾，未达到及格线，请重做';
      pop.style.display = 'block';
    } else {
      cardsDoc.getElementById('quizTask').classList.add('ans-job-finished');
    }
    if (typeof counters.afterConfirm === 'function') counters.afterConfirm();
  });
  doc.getElementById('popno').addEventListener('click', () => { counters.cancel++; pop.style.display = 'none'; });
  doc.getElementById('next').addEventListener('click', () => { counters.next++; });

  const storage = new Map();
  if (opts.storage) for (const [k, v] of Object.entries(opts.storage)) storage.set(k, v);
  const env = {
    getValue: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
    setValue: (key, value) => { storage.set(key, value); },
    request: async (cfg, messages) => {
      counters.request++;
      if (typeof opts.reply === 'function') return opts.reply(messages);
      const raw = messages.find(m => m.role === 'user').content;
      const payload = JSON.parse(raw.slice(raw.indexOf('[')));
      return JSON.stringify({ answers: payload.map(q => ({
        id: q.id,
        choices: q.type === '多选题' ? ['C', 'A'] : (q.id === '101' ? ['B'] : (q.id === '103' ? ['A'] : ['B']))
      })) });
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 8))),
    now: () => Date.now(),
    setInterval: (fn, ms) => setInterval(fn, 15),
    clearInterval: id => clearInterval(id),
    pageBridge: opts.pageBridge === true,
    getTopDocument: () => doc,
    getTopWindow: () => window,
    getLocation: () => window.location
  };
  const engine = new lib.AutoStudyEngine(env);
  // Keep probe timing short without changing production defaults.
  engine.cfg.submitTimeoutMs = 800;
  engine.cfg.outcomeTimeoutMs = 800;
  return { dom, window, doc, cardsDoc, videoFrame, quizFrame, contentFrame, quizDoc, video, media, counters, storage, env, engine, pop, popok };
}

async function waitFor(predicate, label, timeoutMs, engine) {
  const limit = Date.now() + (timeoutMs || 4000);
  while (Date.now() < limit) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  const debug = engine ? '；状态=' + engine.status + '；阶段=' + engine.phase + '；日志=' + engine.logs.map(l => l.text).join(' | ') : '';
  assert.fail('等待超时：' + label + debug);
}

test('全链路引擎：真实播放调用→AI 作答→原生选点→提交确认→完成标记→原生下一节；刷新后自动继续', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model', rate: 2, mute: true });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '自动进入下一节', 4000, h.engine);
  assert.equal(h.media.playCalls, 1);
  assert.equal(h.video.muted, true);
  assert.equal(h.video.playbackRate, 2);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  assert.equal(h.counters.cancel, 0);
  assert.equal(h.counters.next, 1);
  assert.equal(h.cardsDoc.getElementById('quizTask').classList.contains('ans-job-finished'), true);
  assert.equal(h.quizDoc.getElementById('answer101').value, 'B');
  assert.equal(h.quizDoc.getElementById('answer102').value, 'AC');
  assert.equal(h.quizDoc.getElementById('answer103').value, 'true');
  const key = h.engine.ledgerKeyFor('work-101', h.doc, h.cardsDoc);
  assert.equal(h.engine.ledger[key].stage, 'done');
  assert.equal(h.storage.get(lib.RESUME_KEY), '1');
  assert.match(h.engine.status, /下一节/);
  const timeline = h.engine.diagnostics.map(entry => entry.code);
  for (const expected of ['RUN_START', 'QUIZ_WAIT_START', 'QUIZ_LOADED', 'AI_REQUEST_START', 'AI_RESPONSE_RECEIVED',
    'AI_ANSWER_ACCEPTED', 'QUIZ_FILLED', 'SUBMIT_CLICKED', 'CONFIRM_POPUP_SEEN', 'CONFIRM_CLICK', 'SUBMIT_CONFIRMED', 'OUTCOME_COMPLETED']) {
    assert.equal(timeline.includes(expected), true, '诊断时间线缺少 ' + expected);
  }
  assert.equal(h.storage.has(lib.DIAGNOSTICS_KEY), true);
  assert.equal(JSON.parse(h.storage.get(lib.DIAGNOSTICS_KEY)).length, h.engine.diagnostics.length);

  // Simulate a full document reload between chapters while the persisted resume intent is still set.
  h.engine.pause('模拟刷新', 'paused');
  assert.equal(h.storage.get(lib.RESUME_KEY), '0');
  h.storage.set(lib.RESUME_KEY, '1');
  const reloaded = new lib.AutoStudyEngine(h.env);
  reloaded.cfg.submitTimeoutMs = 800;
  reloaded.cfg.outcomeTimeoutMs = 800;
  t.after(() => { try { reloaded.pause('测试清理2', 'paused'); } catch (_) {} });
  assert.equal(reloaded.shouldResume, true);
  assert.equal(reloaded.resumeAfterNavigation(), true);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(reloaded.diagnostics.length >= h.engine.diagnostics.length, true);
  reloaded.pause('测试结束', 'paused');
});

test('真实诊断日志层级：work 外层 iframe 无题目时，只在本任务内层 frame_content 作答并完成', async t => {
  const h = createEngineHarness({ nestedQuiz: true });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  const wrapperDoc = h.quizFrame.contentDocument;
  assert.equal(wrapperDoc.querySelectorAll('.TiMu').length, 0);
  assert.equal(wrapperDoc.getElementById('form1'), null);
  assert.equal(wrapperDoc.querySelector('.btnSubmit'), null);
  assert.equal(h.contentFrame.id, 'frame_content');
  assert.equal(h.quizDoc.querySelectorAll('.TiMu').length, 3);
  assert.equal(h.quizDoc.querySelectorAll('.btnSubmit').length, 1);

  const staleQuizDoc = h.cardsDoc.querySelector('iframe[jobid="work-previous"]').contentDocument;
  assert.equal(lib.findWorkDocument(h.cardsDoc, h.quizFrame), h.quizDoc);
  assert.notEqual(lib.findWorkDocument(h.cardsDoc, h.quizFrame), staleQuizDoc);
  assert.throws(() => lib.extractQuestions(wrapperDoc), err => err.code === 'QUIZ_NOT_LOADED' && /没有发现题目/.test(err.message));
  assert.equal(lib.extractQuestions(h.quizDoc).length, 3);

  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '嵌套答题页作答复完成并进入下一节', 4000, h.engine);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  assert.equal(h.counters.cancel, 0);
  assert.equal(h.quizDoc.getElementById('answer101').value, 'B');
  assert.equal(h.quizDoc.getElementById('answer102').value, 'AC');
  assert.equal(h.quizDoc.getElementById('answer103').value, 'true');
  // The decoy in another (previous) task frame must remain untouched.
  assert.equal(staleQuizDoc.getElementById('answer999').value, '');
  assert.equal(staleQuizDoc.querySelectorAll('.check_answer').length, 0);
  assert.equal(h.cardsDoc.getElementById('quizTask').classList.contains('ans-job-finished'), true);
  const found = h.engine.diagnostics.find(entry => entry.code === 'QUIZ_WORK_FRAME_FOUND');
  assert.ok(found, '应记录找到嵌套答题文档');
  assert.equal(found.data.nestedInTaskFrame, true);
  assert.equal(found.data.workDoc.questionCount, 3);
  assert.equal(found.data.taskOuterDoc.questionCount, 0);
  assert.equal(h.engine.diagnostics.some(entry => entry.code === 'QUIZ_LOAD_TIMEOUT'), false);
  const snapshot = h.engine.collectQuizDiagnostics('work-101');
  assert.equal(snapshot.resolvedQuizFrameNested, true);
  assert.equal(snapshot.resolvedQuizFrame.questionCount, 3);
  assert.equal(snapshot.ownFrameExtract.questionCount, 0);
});

test('平台低分/重做弹窗：不自动重答、不重复提交，并保留失败记录', async t => {
  const h = createEngineHarness({ lowScore: true });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'blocked', '未通过后暂停', 4000, h.engine);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.next, 0);
  assert.equal(h.counters.cancel, 0);
  const key = h.engine.ledgerKeyFor('work-101', h.doc, h.cardsDoc);
  assert.equal(h.engine.ledger[key].stage, 'failed');
  assert.match(h.engine.status, /未通过|需重做|不会自动重做/);
  assert.equal(h.storage.get(lib.RESUME_KEY), '0');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
});

test('模型格式错误只重试一次，随后停止且不填答、不提交', async t => {
  const h = createEngineHarness({ reply: () => '这不是 JSON' });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'error', '格式错误后停止', 4000, h.engine);
  assert.equal(h.counters.request, 2);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.quizDoc.getElementById('answer101').value, '');
  assert.match(h.engine.status, /格式|JSON|有效答案/);
});

test('诊断文本脱敏：导出包含时间线而隐藏 API Key、Authorization 与链接敏感参数', () => {
  const secret = 'sk-diagnostic-secret-0123456789';
  const exported = lib.formatDiagnosticLog([
    { at: 1780000000000, session: 'test', phase: 'error', jobid: 'work-101', level: 'error', code: 'AI_REQUEST_FAILED', message: 'AI 请求失败 Bearer abcdef123456', data: {
      apiKey: secret, authorization: 'Bearer abcdef123456', note: 'api_key=plain-secret-token',
      url: 'https://smartcourse.hust.edu.cn/study?enc=private-nonce&cpi=private-id&chapterId=593298',
      error: { message: '令牌 ' + secret + ' 被拒绝' }
    } }
  ], { version: lib.VERSION, exportedAt: 1780000000000, timeZone: 'Asia/Shanghai', status: '已停止', phase: 'error', running: false, jobid: 'work-101' });
  for (const raw of [secret, 'abcdef123456', 'plain-secret-token', 'private-nonce', 'private-id']) {
    assert.equal(exported.includes(raw), false, '导出日志不应包含敏感值 ' + raw);
  }
  assert.match(exported, /\[AI_REQUEST_FAILED\]/);
  assert.match(exported, /\[REDACTED\]/);
  assert.match(exported, /chapterId=593298/);
  assert.match(lib.safeDiagnosticFilename(new Date(2026, 11, 19, 23, 4, 5).getTime()), /^hust-smartcourse-diagnostics-20261219-230405\.log$/);
});

test('答题页加载超时：持久日志包含等待阶段、超时码、工作文档快照且不提交', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.quizDoc.body.innerHTML = '<form id="form1"><div id="loading">题目正在加载</div></form>';
  const secret = 'sk-load-timeout-secret-0123456789';
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: secret, model: 'test-model' });
  h.engine.cfg.quizLoadTimeoutMs = 45;
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'error', '答题页加载超时后停止', 4000, h.engine);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.confirm, 0);
  const entries = JSON.parse(h.storage.get(lib.DIAGNOSTICS_KEY));
  const timeout = entries.find(entry => entry.code === 'QUIZ_LOAD_TIMEOUT');
  assert.ok(timeout, '应记录 QUIZ_LOAD_TIMEOUT');
  assert.equal(timeout.level, 'error');
  assert.equal(timeout.jobid, 'work-101');
  assert.equal(timeout.data.timeoutMs, 45);
  assert.equal(timeout.data.workDocAccessible, true);
  assert.match(timeout.data.lastExtractError.message, /未找到|题目/);
  const failed = entries.find(entry => entry.code === 'QUIZ_FAILED');
  assert.ok(failed, '应记录 QUIZ_FAILED');
  assert.equal(failed.data.error.code, 'QUIZ_NOT_LOADED');
  assert.equal(failed.data.snapshot.ownFrameExtract.questionCount, 0);
  assert.equal(failed.data.snapshot.ownFrameExtract.hasForm, true);
  assert.equal(failed.data.snapshot.popup.visible, false);
  assert.match(failed.data.snapshot.page.documents.map(doc => doc.bodyExcerpt).join(' '), /题目正在加载/);
  const exported = h.engine.exportDiagnostics();
  assert.match(exported, /\[QUIZ_LOAD_TIMEOUT\]/);
  assert.match(exported, /题目正在加载/);
  assert.equal(exported.includes(secret), false);
  const reloaded = new lib.AutoStudyEngine(h.env);
  assert.equal(reloaded.diagnostics.length, entries.length + 1);
  assert.deepEqual(reloaded.diagnostics.slice(0, -1), entries);
  assert.match(reloaded.diagnostics[entries.length].message, /脚本已加载/);
});

test('AI 接口超时：持久日志区分请求开始、失败、超时细节与最终停止', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.env.request = async () => {
    h.counters.request++;
    await new Promise(resolve => setTimeout(resolve, 12));
    const err = new lib.UserFacingError('AI 接口请求超时，已暂停。请检查网络后继续。', 'TIMEOUT');
    err.details = { stage: 'request_timeout', timeoutMs: 120000, elapsedMs: 120000, endpointHost: 'api.example.test' };
    throw err;
  };
  const secret = 'sk-ai-timeout-secret-0123456789';
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: secret, model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'error', 'AI 请求超时后停止', 4000, h.engine);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 0);
  const entries = JSON.parse(h.storage.get(lib.DIAGNOSTICS_KEY));
  const start = entries.find(entry => entry.code === 'AI_REQUEST_START');
  const failed = entries.find(entry => entry.code === 'AI_REQUEST_FAILED');
  const stopped = entries.find(entry => entry.code === 'QUIZ_FAILED');
  assert.ok(start && failed && stopped);
  assert.equal(start.data.attempt, 1);
  assert.equal(start.data.questionCount, 3);
  assert.equal(start.data.model, 'test-model');
  assert.equal(start.data.endpoint.host, 'api.example.test');
  assert.equal(failed.data.error.code, 'TIMEOUT');
  assert.equal(failed.data.error.details.stage, 'request_timeout');
  assert.equal(failed.data.attempt, 1);
  assert.equal(stopped.data.error.details.stage, 'request_timeout');
  assert.equal(stopped.data.snapshot.ledger.requested, undefined);
  const exported = h.engine.exportDiagnostics();
  assert.match(exported, /"stage": "request_timeout"/);
  assert.match(exported, /AI 接口请求超时/);
  assert.equal(exported.includes(secret), false);
});

function installVideoJsPlayerMock(h, options) {
  const opts = options || {};
  const win = h.videoFrame.contentWindow;
  const video = h.video;
  const media = h.media;
  Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => media.currentTime,
    set: value => { media.currentTime = Number(value); }
  });
  const originalReport = function (duration, position) {
    return { completed: false, duration, position };
  };
  const calls = { triggers: [], snapshots: [], completion: 0, patchedAtTrigger: false };
  let player;
  player = {
    reportProgress: originalReport,
    el: () => video,
    duration: () => 120,
    muted: value => {
      if (value === undefined) return Boolean(video.muted);
      video.muted = Boolean(value);
      return player;
    },
    currentTime: value => {
      if (value === undefined) return media.currentTime;
      media.currentTime = Number(value);
      return player;
    },
    play: () => {
      media.playCalls++;
      media.paused = false;
      return Promise.resolve();
    },
    trigger: name => {
      calls.triggers.push(name);
      if (name === 'ended') {
        media.endedTriggers++;
        calls.patchedAtTrigger = player.reportProgress !== originalReport;
        calls.snapshots.push(player.reportProgress(120, 120));
      }
      return player;
    }
  };
  win.videojs = { getAllPlayers: () => [player] };
  win.ed_complete = function () {
    calls.completion++;
    if (opts.complete !== false) h.cardsDoc.getElementById('videoTask').classList.add('ans-job-finished');
  };
  return { win, player, originalReport, calls };
}

test('秒刷模式默认关闭，只有显式为 true 才启用', () => {
  assert.equal(lib.DEFAULT_CONFIG.fastVideo, false);
  const defaults = lib.normalizeConfig({});
  assert.equal(defaults.fastVideo, false);
  assert.equal(lib.normalizeConfig({ fastVideo: 'true' }).fastVideo, false);
  assert.equal(lib.normalizeConfig({ fastVideo: 1 }).fastVideo, false);
  const enabled = lib.normalizeConfig({ fastVideo: true, rate: 2, mute: true });
  assert.equal(enabled.fastVideo, true);
  assert.equal(enabled.rate, 2);
  assert.equal(enabled.mute, true);
  const shown = lib.publicConfig(enabled);
  assert.equal(shown.fastVideo, true);
  assert.equal(JSON.stringify(shown).includes('apiKey'), false);
});

test('秒刷模式全链路：video.js 结束事件→原生 ed_complete→平台完成标记→恢复补丁→下一节', async t => {
  const h = createEngineHarness({ completeOnPlay: false });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  const mock = installVideoJsPlayerMock(h);
  h.engine.fastVideoCompleteDelayMs = 20;
  h.engine.fastVideoConfirmWaitMs = 300;
  h.engine.updateConfig({
    endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model',
    fastVideo: true, rate: 2
  });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '秒刷模式完成视频与答题后进入下一节', 4000, h.engine);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  assert.equal(h.counters.next, 1);
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 1);
  assert.equal(mock.calls.completion, 1);
  assert.equal(h.media.playCalls, 1);
  assert.equal(h.media.endedTriggers, 1);
  assert.equal(h.media.currentTime, 120);
  assert.equal(h.video.muted, true);
  assert.equal(mock.calls.patchedAtTrigger, true);
  assert.deepEqual(mock.calls.snapshots[0], { completed: true, duration: 120, position: 120 });
  assert.equal(mock.player.reportProgress, mock.originalReport, '平台确认后必须恢复播放器上报函数');
  assert.equal(h.cardsDoc.getElementById('videoTask').classList.contains('ans-job-finished'), true);
  assert.equal(h.engine.fastVideoJobs.size, 0);
  const entries = h.engine.diagnostics;
  const triggered = entries.find(entry => entry.code === 'FAST_VIDEO_TRIGGERED');
  const confirmed = entries.find(entry => entry.code === 'FAST_VIDEO_CONFIRMED');
  assert.ok(triggered && confirmed, '应记录触发和平台确认');
  assert.equal(triggered.jobid, 'video-1');
  assert.equal(triggered.data.via, 'videojs');
  assert.equal(triggered.data.duration, 120);
  assert.equal(triggered.data.patched, true);
  assert.equal(triggered.data.completionScheduled, true);
  assert.equal(triggered.data.inputRate, 2);
  assert.equal(confirmed.jobid, 'video-1');
  assert.equal(confirmed.data.restored, true);
  assert.equal(confirmed.data.elapsedMs >= 0, true);
  assert.ok(entries.some(entry => entry.code === 'FAST_VIDEO_COMPLETE_CALLED' && entry.jobid === 'video-1'));
  assert.equal(h.storage.get(lib.RESUME_KEY), '1');
});

test('秒刷模式未确认：超时暂停、保留诊断、恢复补丁且不自动进下一节或重复触发', async t => {
  const h = createEngineHarness({ completeOnPlay: false });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('quizTask').remove();
  const mock = installVideoJsPlayerMock(h, { complete: false });
  h.engine.fastVideoCompleteDelayMs = 10;
  h.engine.fastVideoConfirmWaitMs = 70;
  h.engine.updateConfig({
    endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model',
    fastVideo: true
  });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'blocked', '未收到完成标记后暂停', 4000, h.engine);
  assert.equal(h.engine.running, false);
  assert.match(h.engine.status, /超时/);
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 1);
  assert.equal(h.media.endedTriggers, 1);
  assert.equal(mock.calls.completion, 1);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.next, 0);
  assert.equal(h.cardsDoc.getElementById('videoTask').classList.contains('ans-job-finished'), false);
  assert.equal(mock.player.reportProgress, mock.originalReport);
  assert.equal(h.storage.get(lib.RESUME_KEY), '0');
  assert.equal(h.engine.fastVideoJobs.size, 0);
  const failed = h.engine.diagnostics.find(entry => entry.code === 'FAST_VIDEO_UNCONFIRMED');
  assert.ok(failed, '应记录 FAST_VIDEO_UNCONFIRMED');
  assert.equal(failed.level, 'error');
  assert.equal(failed.jobid, 'video-1');
  assert.equal(failed.data.via, 'videojs');
  assert.equal(failed.data.patched, true);
  assert.equal(failed.data.completionCalled, true);
  assert.equal(failed.data.elapsedMs >= 70, true);
  await new Promise(resolve => setTimeout(resolve, 140));
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 1, '失败后不得重复触发');
  assert.equal(mock.calls.completion, 1);
  assert.equal(h.counters.next, 0);
});

test('秒刷模式加载超时：只静音预热一次，不触发结束/完成，记录原因后暂停', async t => {
  const h = createEngineHarness({ completeOnPlay: false });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('quizTask').remove();
  h.engine.fastVideoLoadWaitMs = 45;
  h.engine.updateConfig({
    endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model',
    fastVideo: true
  });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'blocked', '视频时长或播放器未就绪时暂停', 4000, h.engine);
  assert.equal(h.media.playCalls, 1, '未知时长时只发起一次静音预加载');
  assert.equal(h.media.endedTriggers, 0);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.next, 0);
  assert.equal(h.cardsDoc.getElementById('videoTask').classList.contains('ans-job-finished'), false);
  assert.equal(h.storage.get(lib.RESUME_KEY), '0');
  assert.equal(h.engine.fastVideoJobs.size, 0);
  const failed = h.engine.diagnostics.find(entry => entry.code === 'FAST_VIDEO_NOT_READY');
  assert.ok(failed, '应记录 FAST_VIDEO_NOT_READY');
  assert.equal(failed.level, 'error');
  assert.equal(failed.jobid, 'video-1');
  assert.equal(failed.data.patched, false);
  assert.equal(failed.data.completionScheduled, false);
  assert.equal(failed.data.waitedMs >= 45, true);
  assert.equal(failed.data.warmupAttempted, true);
  assert.equal(failed.data.warmupError, '');
  assert.equal(failed.data.readiness.videoFound, true);
  assert.equal(failed.data.readiness.duration, null);
  assert.match(failed.data.triggerError, /最后状态/);
  const warmup = h.engine.diagnostics.filter(entry => entry.code === 'FAST_VIDEO_WARMUP');
  const waiting = h.engine.diagnostics.filter(entry => entry.code === 'FAST_VIDEO_WAITING');
  assert.equal(warmup.length, 1);
  assert.ok(waiting.length >= 1);
  assert.equal(warmup[0].jobid, 'video-1');
  assert.equal(warmup[0].data.warmupAttempted, true);
  assert.equal(warmup[0].data.duration, null);
  assert.equal(waiting[0].data.warmupAttempted, true);
  assert.equal(h.media.playCalls, 1, '等待期间不得反复调用 play()');
  assert.equal(h.engine.diagnostics.some(entry => entry.code === 'FAST_VIDEO_TRIGGERED'), false);
});

test('秒刷页面桥：上报补丁、ed_complete 延迟调用、恢复和取消都生效', async t => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><video id="video_html5_api"></video></body></html>', {
    url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/studentstudy?chapterId=593298',
    runScripts: 'dangerously'
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const video = win.document.querySelector('video');
  const media = { currentTime: 0, endedTriggers: 0, complete: 0 };
  Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => media.currentTime,
    set: value => { media.currentTime = Number(value); }
  });
  const originalReport = function (duration, position) { return { completed: false, duration, position }; };
  const calls = { patchedAtTrigger: false, snapshot: null };
  const player = {
    reportProgress: originalReport,
    el: () => video,
    duration: () => 120,
    muted: value => { video.muted = Boolean(value); return player; },
    currentTime: value => { media.currentTime = Number(value); return player; },
    play: () => Promise.resolve(),
    trigger: name => {
      if (name === 'ended') {
        media.endedTriggers++;
        calls.patchedAtTrigger = player.reportProgress !== originalReport;
        calls.snapshot = player.reportProgress(120, 120);
      }
      return player;
    }
  };
  win.videojs = { getAllPlayers: () => [player] };
  win.ed_complete = () => { media.complete++; };
  const runBridge = (jobid, delayMs) => {
    win.eval('(' + lib.fastVideoPageBridge.toString() + ')(' + JSON.stringify(jobid) + ',' + delayMs + ')');
  };
  runBridge('video-bridge', 10);
  assert.equal(video.getAttribute('data-hust-fast-phase'), 'triggered');
  assert.equal(video.getAttribute('data-hust-fast-via'), 'videojs');
  assert.equal(video.getAttribute('data-hust-fast-duration'), '120');
  assert.equal(video.getAttribute('data-hust-fast-patched'), '1');
  assert.equal(video.getAttribute('data-hust-fast-completion'), 'scheduled');
  assert.equal(media.currentTime, 120);
  assert.equal(video.muted, true);
  assert.equal(media.endedTriggers, 1);
  assert.equal(calls.patchedAtTrigger, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.snapshot)), { completed: true, duration: 120, position: 120 });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(media.complete, 1);
  win.document.dispatchEvent(new win.Event('hust-smartcourse-fast-restore'));
  assert.equal(player.reportProgress, originalReport, '恢复事件应还原 reportProgress');
  runBridge('video-bridge-2', 120);
  assert.equal(video.getAttribute('data-hust-fast-job'), 'video-bridge-2');
  assert.equal(video.getAttribute('data-hust-fast-patched'), '1');
  assert.notEqual(player.reportProgress, originalReport);
  win.document.dispatchEvent(new win.Event('hust-smartcourse-fast-cancel'));
  assert.equal(player.reportProgress, originalReport, '取消事件应立即还原 reportProgress');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(media.complete, 1, '取消后不得再调用 ed_complete');
});

test('秒刷沙箱路径：脚本注入后在页面世界执行并可通过桥恢复', async t => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><video id="video_html5_api"></video></body></html>', {
    url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/studentstudy?chapterId=593298',
    runScripts: 'dangerously'
  });
  t.after(() => dom.window.close());
  const rawWin = dom.window;
  const rawDoc = rawWin.document;
  const video = rawDoc.querySelector('video');
  const media = { currentTime: 0, complete: 0, playCalls: 0 };
  Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => media.currentTime,
    set: value => { media.currentTime = Number(value); }
  });
  const originalReport = function (duration, position) { return { completed: false, duration, position }; };
  const player = {
    reportProgress: originalReport,
    el: () => video,
    duration: () => 120,
    muted: value => { video.muted = Boolean(value); return player; },
    currentTime: value => { media.currentTime = Number(value); return player; },
    play: () => { media.playCalls++; return Promise.resolve(); },
    trigger: () => player
  };
  rawWin.videojs = { getAllPlayers: () => [player] };
  rawWin.ed_complete = () => { media.complete++; };
  // The userscript sandbox cannot see page globals on this window, while the
  // injected <script> still executes in the page's real JavaScript world.
  const sandboxWin = { Event: rawWin.Event };
  const sandboxDoc = new Proxy(rawDoc, {
    get(target, property) {
      if (property === 'defaultView') return sandboxWin;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const result = lib.triggerFastVideo(video, sandboxDoc, { useBridge: true, jobid: 'video-proxy', completeDelayMs: 10 });
  assert.equal(result.ready, true);
  assert.equal(result.ok, true);
  assert.equal(result.bridge, true);
  assert.equal(result.via, 'videojs');
  assert.equal(result.duration, 120);
  assert.equal(result.patched, true);
  assert.equal(result.completionScheduled, true);
  assert.equal(video.getAttribute('data-hust-fast-phase'), 'triggered');
  assert.equal(media.currentTime, 120);
  assert.equal(media.playCalls, 1);
  assert.notEqual(player.reportProgress, originalReport);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(media.complete, 1);
  assert.equal(lib.restoreFastVideoPatch(result.patch), true);
  assert.equal(player.reportProgress, originalReport);
});

test('秒刷冷启动：时长稍后才可用时先静音预热，就绪后只触发一次并记录等待原因', async t => {
  const h = createEngineHarness({ completeOnPlay: false });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('quizTask').remove();
  const mock = installVideoJsPlayerMock(h, { complete: false });
  let duration = NaN;
  Object.defineProperty(h.video, 'duration', { configurable: true, get: () => duration });
  mock.player.duration = () => duration;
  h.engine.fastVideoLoadWaitMs = 1500;
  h.engine.fastVideoCompleteDelayMs = 5;
  h.engine.fastVideoConfirmWaitMs = 90;
  h.engine.updateConfig({
    endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model',
    fastVideo: true
  });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.diagnostics.some(entry => entry.code === 'FAST_VIDEO_WARMUP'), '记录到秒刷预加载', 4000, h.engine);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(h.engine.phase, 'fasting');
  assert.match(h.engine.status, /预加载|视频信息/);
  assert.equal(h.media.playCalls, 1, '等待时长期间只预热一次');
  assert.equal(h.media.endedTriggers, 0);
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 0);
  assert.equal(mock.calls.completion, 0);
  assert.equal(h.media.currentTime, 0);
  assert.equal(h.video.muted, true);
  assert.equal(mock.player.reportProgress, mock.originalReport, '预热时不得改写上报函数或伪造进度');
  assert.equal(h.engine.fastVideoJobs.get('video-1').warmupAttempted, true);
  assert.equal(h.engine.fastVideoJobs.get('video-1').readiness.duration, null);
  duration = 180;
  await waitFor(() => h.engine.phase === 'blocked', '时长就绪后触发结束并进入未确认暂停', 4000, h.engine);
  assert.equal(h.media.playCalls, 2, '一次预热 + 一次正式触发，不得循环触发');
  assert.equal(h.media.endedTriggers, 1);
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 1);
  assert.equal(mock.calls.completion, 1);
  assert.equal(h.media.currentTime, 180);
  assert.equal(h.engine.diagnostics.filter(entry => entry.code === 'FAST_VIDEO_WARMUP').length, 1);
  const triggered = h.engine.diagnostics.filter(entry => entry.code === 'FAST_VIDEO_TRIGGERED');
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].data.duration, 180);
  assert.equal(triggered[0].data.warmupAttempted, true);
  assert.equal(h.engine.diagnostics.some(entry => entry.code === 'FAST_VIDEO_WAITING'), true);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
});

test('秒刷沙箱冷启动：隔离环境中的页面桥等待时长，就绪后触发并恢复补丁', async t => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><video id="video_html5_api"></video></body></html>', {
    url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/studentstudy?chapterId=593298',
    runScripts: 'dangerously'
  });
  t.after(() => dom.window.close());
  const rawWin = dom.window;
  const rawDoc = rawWin.document;
  const video = rawDoc.querySelector('video');
  const media = { duration: NaN, currentTime: 0, playCalls: 0, ended: 0, complete: 0 };
  Object.defineProperty(video, 'duration', { configurable: true, get: () => media.duration });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => media.currentTime,
    set: value => { media.currentTime = Number(value); }
  });
  const originalReport = function (duration, position) { return { completed: false, duration, position }; };
  const player = {
    reportProgress: originalReport,
    el: () => video,
    duration: () => media.duration,
    muted: value => { video.muted = Boolean(value); return player; },
    currentTime: value => { media.currentTime = Number(value); return player; },
    play: () => { media.playCalls++; return Promise.resolve(); },
    trigger: name => { if (name === 'ended') media.ended++; return player; }
  };
  rawWin.videojs = { getAllPlayers: () => [player] };
  rawWin.ed_complete = () => { media.complete++; };
  const sandboxWin = { Event: rawWin.Event };
  const sandboxDoc = new Proxy(rawDoc, {
    get(target, property) {
      if (property === 'defaultView') return sandboxWin;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const waiting = lib.triggerFastVideo(video, sandboxDoc, { useBridge: true, jobid: 'video-cold', completeDelayMs: 5 });
  assert.equal(waiting.ready, false);
  assert.equal(waiting.ok, false);
  assert.equal(waiting.bridge, true);
  assert.equal(waiting.phase, 'waiting');
  assert.equal(waiting.warmupAttempted, true);
  assert.equal(waiting.warmupError, '');
  assert.equal(waiting.playerFound, true);
  assert.equal(media.playCalls, 1);
  assert.equal(media.ended, 0);
  assert.equal(media.currentTime, 0);
  assert.equal(player.reportProgress, originalReport, '未就绪时不得改写平台上报函数');
  assert.equal(video.getAttribute('data-hust-fast-phase'), 'waiting');
  assert.equal(video.getAttribute('data-hust-fast-warmup'), '1');
  assert.equal(video.getAttribute('data-hust-fast-completion'), null);
  // The engine's later ticks pass allowWarmup:false; the page bridge must still
  // remember its one warmup and must not return a cached "triggered" result.
  const stillWaiting = lib.triggerFastVideo(video, sandboxDoc, { useBridge: true, jobid: 'video-cold', completeDelayMs: 5, allowWarmup: false });
  assert.equal(stillWaiting.ready, false);
  assert.equal(stillWaiting.warmupAttempted, true);
  assert.equal(media.playCalls, 1);
  assert.equal(media.ended, 0);
  media.duration = 180;
  const ready = lib.triggerFastVideo(video, sandboxDoc, { useBridge: true, jobid: 'video-cold', completeDelayMs: 5, allowWarmup: false });
  assert.equal(ready.ready, true);
  assert.equal(ready.ok, true);
  assert.equal(ready.bridge, true);
  assert.equal(ready.duration, 180);
  assert.equal(ready.patched, true);
  assert.equal(media.playCalls, 2);
  assert.equal(media.ended, 1);
  assert.equal(media.currentTime, 180);
  assert.equal(video.getAttribute('data-hust-fast-phase'), 'triggered');
  assert.notEqual(player.reportProgress, originalReport);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(media.complete, 1);
  assert.equal(lib.restoreFastVideoPatch(ready.patch), true);
  assert.equal(player.reportProgress, originalReport);
});

test('章节没有习题：只完成待处理视频，不调用 AI 或提交答题', async t => {
  const h = createEngineHarness({ completeOnPlay: false });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('quizTask').remove();
  const mock = installVideoJsPlayerMock(h);
  h.engine.fastVideoCompleteDelayMs = 10;
  h.engine.fastVideoConfirmWaitMs = 300;
  h.engine.updateConfig({
    endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model', fastVideo: true
  });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '无习题章节完成视频后进入下一节', 4000, h.engine);
  assert.equal(mock.calls.triggers.filter(name => name === 'ended').length, 1);
  assert.equal(mock.calls.completion, 1);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.confirm, 0);
  const plan = h.engine.diagnostics.find(entry => entry.code === 'TASK_PLAN');
  assert.ok(plan, '应记录章节任务清单');
  assert.deepEqual({ total: plan.data.quizzes.total, pending: plan.data.quizzes.pending }, { total: 0, pending: 0 });
  assert.deepEqual({ total: plan.data.videos.total, pending: plan.data.videos.pending }, { total: 1, pending: 1 });
  assert.match(plan.message, /本章无习题，不调用 AI 答题/);
});

test('完成标记在任务图标上：已完成的视频不重播，继续处理未完成习题', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  // The platform can mark the child job icon instead of the outer attachment.
  h.cardsDoc.querySelector('#videoTask .ans-job-icon').classList.add('ans-job-finished');
  assert.equal(h.cardsDoc.getElementById('videoTask').classList.contains('ans-job-finished'), false);
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model', rate: 2 });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '跳过已完成视频并答完习题', 4000, h.engine);
  assert.equal(h.media.playCalls, 0, '已完成的视频不得再次播放或预热');
  assert.equal(h.media.endedTriggers, 0);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  const plan = h.engine.diagnostics.find(entry => entry.code === 'TASK_PLAN');
  assert.ok(plan);
  assert.deepEqual({ total: plan.data.videos.total, pending: plan.data.videos.pending, finished: plan.data.videos.finished }, { total: 1, pending: 0, finished: 1 });
  assert.deepEqual({ total: plan.data.quizzes.total, pending: plan.data.quizzes.pending }, { total: 1, pending: 1 });
  assert.match(plan.message, /视频均已完成，不再播放或触发/);
});

test('视频和习题均已标记完成：不重播、不调用 AI、不重复提交，直接进入下一节', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('videoTask').classList.add('ans-job-finished');
  h.cardsDoc.getElementById('quizTask').classList.add('ans-job-finished');
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model', fastVideo: true });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '全部任务已完成时直接进入下一节', 4000, h.engine);
  assert.equal(h.media.playCalls, 0);
  assert.equal(h.media.endedTriggers, 0);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.confirm, 0);
  const plan = h.engine.diagnostics.find(entry => entry.code === 'TASK_PLAN');
  assert.ok(plan);
  assert.deepEqual({ pending: plan.data.pending, total: plan.data.total }, { pending: 0, total: 2 });
  assert.match(plan.message, /视频均已完成/);
  assert.match(plan.message, /习题均已完成，不调用 AI 答题/);
});

test('章节没有任何任务点：等待确认后记录空任务清单，不调用 AI 并尝试下一节', async t => {
  const h = createEngineHarness();
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.cardsDoc.getElementById('videoTask').remove();
  h.cardsDoc.getElementById('quizTask').remove();
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model', fastVideo: true });
  assert.equal(h.engine.start(), true);
  // The real engine uses Date.now(); advance only its empty-chapter debounce so the test stays fast.
  h.engine.emptySince = Date.now() - 4000;
  await waitFor(() => h.counters.next === 1, '空任务章节记录清单后进入下一节', 3000, h.engine);
  assert.equal(h.media.playCalls, 0);
  assert.equal(h.media.endedTriggers, 0);
  assert.equal(h.counters.request, 0);
  assert.equal(h.counters.submit, 0);
  const plans = h.engine.diagnostics.filter(entry => entry.code === 'TASK_PLAN');
  assert.equal(plans.length, 1, '同一空章节只应记录一次任务清单');
  assert.equal(plans[0].data.total, 0);
  assert.match(plans[0].message, /本章无视频任务/);
  assert.match(plans[0].message, /本章无习题，不调用 AI 答题/);
});

test('面板秒刷复选框：默认不勾选，保存后写入配置，再次打开按已保存值显示', t => {
  const h = createEngineHarness();
  const previousDocument = global.document;
  t.after(() => {
    global.document = previousDocument;
    try { h.engine.pause('测试清理', 'paused'); } catch (_) {}
    h.dom.window.close();
  });
  global.document = h.doc;
  lib.createPanel(h.engine);
  const host = h.doc.getElementById('hust-smartcourse-auto-host');
  assert.ok(host && host.shadowRoot);
  const shadow = host.shadowRoot;
  const fast = shadow.getElementById('fastVideo');
  const save = shadow.getElementById('save');
  assert.ok(fast && save);
  assert.equal(fast.checked, false);
  assert.match(shadow.getElementById('status').textContent, /就绪/);
  assert.match(shadow.textContent, /秒刷模式/);
  fast.checked = true;
  save.click();
  assert.equal(h.engine.cfg.fastVideo, true);
  assert.equal(JSON.parse(h.storage.get(lib.CONFIG_KEY)).fastVideo, true);
  assert.match(shadow.getElementById('notice').textContent, /设置已保存/);
  fast.checked = false;
  save.click();
  assert.equal(h.engine.cfg.fastVideo, false);
  assert.equal(JSON.parse(h.storage.get(lib.CONFIG_KEY)).fastVideo, false);
  fast.checked = true;
  save.click();
  assert.equal(h.engine.cfg.fastVideo, true);
  const h2 = createEngineHarness({ storage: Object.fromEntries(h.storage) });
  t.after(() => { try { h2.engine.pause('测试清理', 'paused'); } catch (_) {} h2.dom.window.close(); });
  global.document = h2.doc;
  lib.createPanel(h2.engine);
  const reopened = h2.doc.getElementById('hust-smartcourse-auto-host').shadowRoot;
  assert.equal(reopened.getElementById('fastVideo').checked, true, '重载页面后应按已保存配置勾选');
});

test('面板联网搜索开关：默认勾选、模型自动切换、关闭可保存，运行记录默认折叠', t => {
  const h = createEngineHarness();
  const previousDocument = global.document;
  t.after(() => {
    global.document = previousDocument;
    try { h.engine.pause('测试清理', 'paused'); } catch (_) {}
    h.dom.window.close();
  });
  global.document = h.doc;
  lib.createPanel(h.engine);
  const shadow = h.doc.getElementById('hust-smartcourse-auto-host').shadowRoot;
  const search = shadow.getElementById('webSearch');
  const model = shadow.getElementById('model');
  const save = shadow.getElementById('save');
  const runLog = shadow.getElementById('runLog');
  assert.ok(search && model && save && runLog);
  assert.equal(search.checked, true);
  assert.equal(model.value, 'deepseek-flash');
  assert.equal(runLog.tagName, 'DETAILS');
  assert.equal(runLog.open, false);
  assert.equal(runLog.querySelector('summary').textContent.includes('运行记录'), true);
  assert.match(shadow.getElementById('logCount').textContent, /共 \d+ 条/);
  assert.equal(shadow.getElementById('logs').children.length > 0, true);

  // Explicitly saving an incompatible choice reports why; it must not silently disable search.
  model.value = 'deepseek-chat';
  save.click();
  assert.match(shadow.getElementById('notice').textContent, /deepseek-flash/);
  assert.equal(h.engine.cfg.model, 'deepseek-flash');
  assert.equal(h.engine.cfg.webSearch, true);

  search.checked = false;
  model.value = 'deepseek-chat';
  save.click();
  assert.match(shadow.getElementById('notice').textContent, /设置已保存/);
  assert.equal(h.engine.cfg.webSearch, false);
  assert.equal(h.engine.cfg.model, 'deepseek-chat');
  assert.equal(JSON.parse(h.storage.get(lib.CONFIG_KEY)).webSearch, false);

  search.checked = true;
  search.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  assert.equal(model.value, 'deepseek-flash', '重新开启搜索时应把旧的 deepseek-chat 自动切到支持搜索的模型');
  save.click();
  assert.match(shadow.getElementById('notice').textContent, /设置已保存/);
  assert.equal(h.engine.cfg.webSearch, true);
  assert.equal(JSON.parse(h.storage.get(lib.CONFIG_KEY)).webSearch, true);
  assert.equal(JSON.parse(h.storage.get(lib.CONFIG_KEY)).model, 'deepseek-flash');

  runLog.open = true;
  h.engine.emit(true);
  assert.equal(runLog.open, true, '刷新状态不能把用户已展开的运行记录重新折叠');
});

test('联网搜索引擎链路：官方配置发送工具并记录搜索统计，旧版官方配置自动迁移', async t => {
  const legacy = createEngineHarness({
    storage: {
      [lib.CONFIG_KEY]: JSON.stringify({ endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-test' })
    }
  });
  t.after(() => { try { legacy.engine.pause('测试清理', 'paused'); } catch (_) {} legacy.dom.window.close(); });
  assert.equal(legacy.engine.cfg.model, 'deepseek-flash');
  assert.equal(legacy.engine.cfg.webSearch, true);

  const reply = messages => {
    const raw = messages.find(m => m.role === 'user').content;
    const payload = JSON.parse(raw.slice(raw.indexOf('[')));
    return {
      content: JSON.stringify({ answers: payload.map(q => ({
        id: q.id,
        choices: q.type === '多选题' ? ['C', 'A'] : (q.id === '101' ? ['B'] : (q.id === '103' ? ['A'] : ['B']))
      })) }),
      meta: { gatewayModel: 'deepseek-flash', finishReason: 'stop', searchRequests: 2, fetchRequests: 1, imageSearchRequests: 0 }
    };
  };
  const h = createEngineHarness({ reply });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  h.engine.updateConfig({ endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash', webSearch: true, apiKey: 'sk-test' });
  h.engine.running = true;
  h.engine.runToken = 7;
  const parsed = await h.engine.requestAnswers(lib.extractQuestions(h.quizDoc), 7);
  assert.equal(parsed.size, 3);
  const start = h.engine.diagnostics.find(entry => entry.code === 'AI_REQUEST_START');
  const received = h.engine.diagnostics.find(entry => entry.code === 'AI_RESPONSE_RECEIVED');
  const accepted = h.engine.diagnostics.find(entry => entry.code === 'AI_ANSWER_ACCEPTED');
  assert.equal(start.data.webSearch, true);
  assert.equal(received.data.searchRequests, 2);
  assert.equal(received.data.fetchRequests, 1);
  assert.equal(received.data.gatewayModel, 'deepseek-flash');
  assert.equal(accepted.data.searchRequests, 2);
  assert.equal(Object.values(h.counters).includes('sk-test'), false);
  assert.equal(h.engine.logs.some(entry => /本次联网检索 2 次，读取 1 次/.test(entry.text)), true);
  assert.equal(JSON.stringify(h.engine.exportDiagnostics()).includes('sk-test'), false);
});

function fillOnlyQuizBody() {
  const blanks = [1, 2, 3].map(index => {
    const id = 'answerEditor119' + index;
    return '<div class="blankItemDiv"><span class="tiankong">第' + index + '空：</span>' +
      '<div class="InpDIV" id="inpDiv119' + index + '"></div><div class="textDIV" style="display:none">' +
      '<textarea id="' + id + '" name="' + id + '"></textarea></div></div>';
  }).join('');
  return '<form id="form1"><div class="TiMu newTiMu" data="2"><div class="Zy_TItle"><i class="fl">1</i>' +
    '<div class="clearfix fontLabel"><span class="newZy_TItle">【填空题】</span>' +
    '<p>政治安全，主要是指一个国家由____、____和____为要素组成的政治体系。</p>（10.0分）</div></div>' +
    blanks + '<input type="hidden" id="answertype119" value="2"></div>' +
    '<a class="btnSubmit" href="javascript:void(0)">提交</a></form>';
}

function addFillEngineHarness(h) {
  h.quizDoc.body.innerHTML = fillOnlyQuizBody();
  const editors = new Map();
  // The quiz is in a child frame, so its UEditor global belongs to that frame's window.
  h.quizDoc.defaultView.UE = { getEditor: id => editors.get(id) || null };
  for (const textarea of h.quizDoc.querySelectorAll('textarea')) {
    const editor = {
      isReady: 1,
      html: '',
      ignoreWrites: false,
      getContent() { return this.html; },
      setContent(html) { if (!this.ignoreWrites) this.html = '<p>' + html + '</p>'; },
      sync() { textarea.value = this.getContent(); }
    };
    editors.set(textarea.id, editor);
  }
  h.quizDoc.querySelector('.btnSubmit').addEventListener('click', () => {
    h.counters.submit++;
    // Match the native toadd validation: a blank UEditor blocks submission.
    for (const editor of editors.values()) {
      if (!editor.getContent()) throw new Error('native submit saw an unanswered fill blank');
    }
    h.pop.style.display = 'block';
  });
  return editors;
}

const fillIntegrationReply = messages => {
  const payload = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('[')));
  assert.equal(payload.length, 1);
  assert.equal(payload[0].type, '填空题');
  assert.equal(payload[0].blankCount, 3);
  assert.deepEqual(payload[0].blanks.map(blank => blank.hint), ['第1空', '第2空', '第3空']);
  return JSON.stringify({ answers: [{ id: payload[0].id, blanks: ['人民安全', '政治安全', '经济安全'] }] });
};

test('填空题全链路：AI 返回 blanks → UEditor 与文本框同步 → 原生提交确认 → 下一节', async t => {
  const h = createEngineHarness({ reply: fillIntegrationReply });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  const editors = addFillEngineHarness(h);
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.counters.next === 1, '填空题作答、提交并进入下一节', 4000, h.engine);
  assert.equal(h.media.playCalls, 1);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 1);
  assert.equal(h.counters.confirm, 1);
  assert.equal(h.counters.next, 1);
  assert.deepEqual([...editors.values()].map(editor => editor.getContent()), ['<p>人民安全</p>', '<p>政治安全</p>', '<p>经济安全</p>']);
  assert.deepEqual([...editors.values()].map(editor => editor.html), ['<p>人民安全</p>', '<p>政治安全</p>', '<p>经济安全</p>']);
  assert.deepEqual([...h.quizDoc.querySelectorAll('textarea')].map(t => t.value), [...editors.values()].map(editor => editor.getContent()));
  assert.equal(h.cardsDoc.getElementById('quizTask').classList.contains('ans-job-finished'), true);
  const timeline = h.engine.diagnostics.map(entry => entry.code);
  for (const expected of ['QUIZ_LOADED', 'AI_ANSWER_ACCEPTED', 'QUIZ_FILL_START', 'QUIZ_FILLED', 'SUBMIT_CLICKED', 'SUBMIT_CONFIRMED', 'OUTCOME_COMPLETED']) {
    assert.equal(timeline.includes(expected), true, '诊断时间线缺少 ' + expected);
  }
  const loaded = h.engine.diagnostics.find(entry => entry.code === 'QUIZ_LOADED');
  assert.deepEqual(loaded.data.kinds, ['fill']);
  assert.deepEqual(loaded.data.types, [2]);
  const filled = h.engine.diagnostics.find(entry => entry.code === 'QUIZ_FILLED');
  assert.equal(filled.data.fillQuestionCount, 1);
  assert.deepEqual(filled.data.answers[0], { qid: '119', kind: 'fill', typeCode: 2, filledBlanks: 3 });
});

test('填空题回读失败：记录 QUIZ_FILL_ERROR 详情，绝不提交或进入下一节', async t => {
  const h = createEngineHarness({ reply: fillIntegrationReply });
  t.after(() => { try { h.engine.pause('测试清理', 'paused'); } catch (_) {} h.dom.window.close(); });
  const editors = addFillEngineHarness(h);
  editors.get('answerEditor1192').ignoreWrites = true;
  h.engine.updateConfig({ endpoint: 'https://api.example.test/v1/chat/completions', apiKey: 'sk-test', model: 'test-model' });
  assert.equal(h.engine.start(), true);
  await waitFor(() => h.engine.phase === 'error', '填空写入回读失败后停止', 4000, h.engine);
  assert.equal(h.counters.request, 1);
  assert.equal(h.counters.submit, 0);
  assert.equal(h.counters.confirm, 0);
  assert.equal(h.counters.cancel, 0);
  assert.equal(h.counters.next, 0);
  const failure = h.engine.diagnostics.find(entry => entry.code === 'QUIZ_FILL_ERROR');
  assert.ok(failure, '持久诊断应包含 QUIZ_FILL_ERROR');
  assert.equal(failure.data.jobid, 'work-101');
  assert.equal(failure.data.error.code, 'QUIZ_FILL');
  assert.equal(failure.data.error.details.phase, 'write-content');
  assert.equal(failure.data.error.details.qid, '119');
  assert.equal(failure.data.error.details.blankIndex, 1);
  assert.match(failure.data.error.message, /第 1 题第 2 空/);
  assert.equal(h.engine.diagnostics.some(entry => entry.code === 'QUIZ_FILLED'), false);
  assert.match(h.engine.status, /填空|回读|停止/);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(h.counters.submit, 0, '失败后不得自动重试提交');
});
