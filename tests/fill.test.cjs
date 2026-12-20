'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const lib = require('../src/hust-smartcourse-auto.user.js');

const realWorkFile = () => {
  const file = process.env.HUST_OFFLINE_FILL_HTML || '';
  return file && fs.existsSync(file) ? file : '';
};

function fillQuizHtml() {
  const blanks = [1, 2, 3].map(index => {
    const id = 'answerEditor119' + index;
    return '<div class="blankItemDiv"><span class="tiankong">第' + index + '空：</span>' +
      '<div class="InpDIV" id="inpDiv119' + index + '"></div><div class="textDIV" style="display:none">' +
      '<textarea id="' + id + '" name="' + id + '"></textarea></div></div>';
  }).join('');
  return '<!doctype html><html><body><form id="form1">' +
    '<div class="TiMu newTiMu" data="2"><div class="Zy_TItle"><i class="fl">1</i>' +
    '<div class="clearfix fontLabel"><span class="newZy_TItle">【填空题】</span>' +
    '<p>政治安全，主要是指一个国家由____、____和____为要素组成的政治体系。</p>（10.0分）</div></div>' +
    blanks + '<input type="hidden" id="answertype119" value="2"></div>' +
    '<a class="btnSubmit" href="javascript:void(0)">提交</a></form></body></html>';
}

function installFakeUEditor(window) {
  const instances = new Map();
  window.UE = { getEditor(id) { return instances.get(id) || null; } };
  function add(id, ready) {
    const textarea = window.document.getElementById(id);
    assert.ok(textarea, '测试编辑器对应的 textarea 应存在');
    const editor = {
      isReady: ready ? 1 : 0,
      html: '',
      writes: 0,
      syncs: 0,
      ignoreWrites: false,
      getContent() { return this.html; },
      setContent(html) { this.writes++; if (!this.ignoreWrites) this.html = '<p>' + html + '</p>'; },
      sync() { this.syncs++; textarea.value = this.getContent(); }
    };
    instances.set(id, editor);
    return editor;
  }
  return { instances, add };
}

function makeFillQuiz() {
  const dom = new JSDOM(fillQuizHtml(), { url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/work/reportwork' });
  const q = lib.extractQuestions(dom.window.document)[0];
  const ue = installFakeUEditor(dom.window);
  const editors = q.blanks.map((blank, index) => ue.add(blank.editorId, index !== 1));
  return { dom, doc: dom.window.document, q, editors };
}

test('填空题：提取真实控件结构、按空位提示 AI、严格校验答案格式', () => {
  const { dom, q } = makeFillQuiz();
  try {
    assert.equal(q.qid, '119');
    assert.equal(q.typeCode, 2);
    assert.equal(q.kind, 'fill');
    assert.equal(q.typeLabel, '填空题');
    assert.match(q.stem, /^政治安全/);
    assert.match(q.stem, /政治体系。$/);
    assert.deepEqual(q.blanks.map(b => [b.index, b.label, b.editorId]), [
      [0, '第1空', 'answerEditor1191'],
      [1, '第2空', 'answerEditor1192'],
      [2, '第3空', 'answerEditor1193']
    ]);
    assert.equal(q.answerInput, null);
    const messages = lib.buildMessages([q]);
    assert.match(messages[0].content, /blanks/);
    const payload = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('[')));
    assert.deepEqual(payload[0], {
      id: '119',
      type: '填空题',
      stem: q.stem,
      blankCount: 3,
      blanks: [{ index: 1, hint: '第1空' }, { index: 2, hint: '第2空' }, { index: 3, hint: '第3空' }]
    });
    const good = lib.parseModelOutput(JSON.stringify({ answers: [{ id: '119', blanks: [' 人民 ', '政治安全', '经济安全 '] }] }), [q]);
    assert.deepEqual(good.get('119'), ['人民', '政治安全', '经济安全']);
    assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: [{ id: '119', blanks: ['1', '2'] }] }), [q]), /有 3 个空.*返回了 2 个答案/);
    assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: [{ id: '119', blanks: ['1', ' ', '3'] }] }), [q]), /第 2 空的答案是空的/);
    assert.throws(() => lib.parseModelOutput(JSON.stringify({ answers: [{ id: '119', blanks: '1|2|3' }] }), [q]), /不是数组/);
  } finally {
    dom.window.close();
  }
});

test('填空题：等待 UEditor 就绪、逐空写入、同步并回读编辑器与文本框', async () => {
  const { dom, doc, q, editors } = makeFillQuiz();
  try {
    let finished = false;
    const applied = lib.applyAnswers(doc, [q], new Map([['119', ['人民安全', '政治安全', '经济安全']]]));
    assert.equal(typeof applied.then, 'function');
    applied.then(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(finished, false, '第二个编辑器未就绪时应等待');
    editors[1].isReady = 1;
    await applied;
    assert.deepEqual(editors.map(e => e.getContent()), ['<p>人民安全</p>', '<p>政治安全</p>', '<p>经济安全</p>']);
    assert.deepEqual(editors.map(e => e.writes), [1, 1, 1]);
    assert.deepEqual(editors.map(e => e.syncs), [1, 1, 1]);
    assert.deepEqual(q.blanks.map(b => b.textarea.value), editors.map(e => e.getContent()));
    assert.doesNotThrow(() => lib.verifyFillAnswers(doc, q, ['人民安全', '政治安全', '经济安全']));
    // A rewritten textarea must fail the independent readback before submit.
    q.blanks[2].textarea.value = '被篡改';
    assert.throws(() => lib.verifyFillAnswers(doc, q, ['人民安全', '政治安全', '经济安全']), err => {
      assert.equal(err.code, 'QUIZ_FILL');
      assert.equal(err.details.phase, 'verify-textarea');
      assert.equal(err.details.qid, '119');
      assert.equal(err.details.blankIndex, 2);
      return /第 1 题第 3 空.*提交文本框内容与编辑器不一致/.test(err.message);
    });
  } finally {
    dom.window.close();
  }
});

test('填空题：答案缺空、编辑器写入失败时拒绝静默提交', async () => {
  const first = makeFillQuiz();
  try {
    const { dom, doc, q, editors } = first;
    assert.throws(() => lib.applyAnswers(doc, [q], new Map([['119', ['甲', '乙']]])), /应有 3 个答案/);
    assert.throws(() => lib.applyAnswers(doc, [q], new Map([['119', ['甲', '', '丙']]])), /答案缺失或为空/);
    assert.equal(editors.every(e => e.writes === 0), true, '格式校验失败不得开始写入');
    for (const editor of editors) editor.isReady = 1;
    editors[1].ignoreWrites = true;
    await assert.rejects(lib.applyAnswers(doc, [q], new Map([['119', ['甲', '乙', '丙']]])), err => {
      assert.equal(err.code, 'QUIZ_FILL');
      assert.equal(err.details.phase, 'write-content');
      assert.equal(err.details.qid, '119');
      assert.equal(err.details.blankIndex, 1);
      return /第 1 题第 2 空写入后回读与 AI 答案不一致/.test(err.message);
    });
    assert.equal(q.blanks[1].textarea.value, '');
  } finally {
    first.dom.window.close();
  }
});

test('可选真实混合答题快照：提取选择题与填空题并写入真实编辑器 ID', async t => {
  const file = realWorkFile();
  if (!file) {
    t.skip('未提供 HUST_OFFLINE_FILL_HTML，跳过真实快照的填空题回归。');
    return;
  }
  const dom = new JSDOM(fs.readFileSync(file, 'utf8'), { url: 'https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/work/reportwork' });
  try {
    const { window } = dom;
    const doc = window.document;
    const questions = lib.extractQuestions(doc);
    assert.ok(questions.length > 0);
    assert.ok(questions.some(q => q.kind === 'single'));
    const fills = questions.filter(q => q.kind === 'fill');
    assert.ok(fills.length > 0);
    const ids = fills.flatMap(q => q.blanks.map(b => b.editorId));
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every(id => id.startsWith('answerEditor')));
    assert.ok(fills.every(q => q.blanks.length > 0));
    const messages = lib.buildMessages(questions);
    const parsedPayload = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('[')));
    const fillPayload = parsedPayload.filter(q => q.type === '填空题');
    assert.equal(fillPayload.length, fills.length);
    assert.ok(fillPayload.every(q => q.blankCount === q.blanks.length && q.blankCount > 0));
    const response = {
      answers: questions.map(q => q.kind === 'fill'
        ? { id: q.qid, blanks: q.blanks.map((_, index) => '甲_' + q.qid + '_' + (index + 1)) }
        : { id: q.qid, choices: [q.options[0].letter] })
    };
    const answers = lib.parseModelOutput(JSON.stringify(response), questions);
    const ue = installFakeUEditor(window);
    for (const q of fills) for (const blank of q.blanks) ue.add(blank.editorId, true);
    await lib.applyAnswers(doc, fills, answers);
    for (const q of fills) {
      assert.doesNotThrow(() => lib.verifyFillAnswers(doc, q, answers.get(q.qid)));
      for (const [index, blank] of q.blanks.entries()) {
        assert.equal(blank.textarea.value, '<p>甲_' + q.qid + '_' + (index + 1) + '</p>');
      }
    }
  } finally {
    dom.window.close();
  }
});
