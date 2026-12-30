import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleToolResultOffload } from '../../agent-assets/extensions/eda-tools/handlers/toolResultHook.ts';
import { detectLiveScenario } from '../../agent-assets/extensions/eda-tools/cot-guard/briefingAndScenario.ts';
import { buildTailAnchor } from '../../agent-assets/extensions/eda-tools/cot-guard/roleAnchors.ts';
import { registerCotGuard } from '../../agent-assets/extensions/eda-tools/cot-guard/register.ts';
import { registerSchScript } from '../../agent-assets/extensions/eda-tools/schScriptAgent.ts';

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('v30 tool reliability hardening (agent-assets extensions)', () => {
  test('1. handleToolResultOffload converts read EISDIR on a real directory into clean listing (hiding sensitive files)', () => {
    const dir = makeTmp('eda-read-eisdir-');
    fs.mkdirSync(path.join(dir, '.eda-agent', 'modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.eda-agent', 'plan.yaml'), 'version: 1\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.eda-agent', '.control-secret'), 'TOP_SECRET', 'utf8');
    fs.writeFileSync(path.join(dir, '.eda-agent', 'auth.json'), '{}', 'utf8');

    const rt = { resolveLiveSessionId: () => 'sess-test' };
    const event = {
      toolName: 'read',
      isError: true,
      input: { path: '.eda-agent' },
      content: [{ type: 'text', text: 'EISDIR: illegal operation on a directory, read' }],
    };
    const ctx = { cwd: dir };

    const res = handleToolResultOffload(rt, event, ctx);
    expect(res).toBeDefined();
    expect(res?.isError).toBe(false);
    const outText = res?.content?.[0]?.type === 'text' ? res.content[0].text : '';
    expect(outText).toContain('modules/');
    expect(outText).toContain('plan.yaml');
    expect(outText).not.toContain('.control-secret');
    expect(outText).not.toContain('auth.json');
    expect(outText).toContain('ls 工具');
  });

  test('2. eda_sch_place(block_action="status") before plan returns ok=true, has_plan=false instead of hard error', async () => {
    const dir = makeTmp('eda-sch-status-');
    const script = registerSchScript(
      { on: () => {} },
      async () => ({ ok: true }),
      'T1-power',
      'P1_Power',
      '',
    );
    const res = await script.place(
      { block_action: 'status' },
      { cwd: dir, page: 'P1_Power', signal: undefined },
    );
    expect(res.ok).toBe(true);
    expect(res.has_plan).toBe(false);
    expect(res.block?.phase).toBe('none');
  });

  test('3. cot-guard transitions cleanly to script:verify when block.phase === "verify" and clears stale Block N/N label', () => {
    expect(
      detectLiveScenario('script', { role: 'script', roleLabel: '原理图脚本', phase: 'verify' }),
    ).toBe('script:verify');

    const anchor = buildTailAnchor(
      'NORMAL_ACTIVE',
      {
        role: 'script',
        roleLabel: '原理图脚本',
        phase: 'verify',
        blockLabel: '整页验收 (3/3 块已落盘)',
      },
      32768,
    );
    expect(anchor.assistant).toContain('全部分块均已落盘进入整页验收态');
    expect(anchor.assistant).toContain('eda_sch_place(block_action="sandbox"');

    const handlers = new Map();
    const pi = {
      on(name, fn) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      sendMessage() {},
    };
    const dir = makeTmp('eda-cot-verify-');
    registerCotGuard(pi, {
      role: 'script',
      taskId: 'T2',
      piHomeDir: dir,
    });
    const emit = (name, ev) => {
      for (const fn of handlers.get(name) ?? []) fn(ev, { cwd: dir });
    };
    // First receive Block 3/3
    emit('tool_result', {
      toolName: 'eda_sch_place',
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            clean: true,
            block: { block_id: 3, total: 3, phase: 'sandbox', refs: ['R13', 'R14', 'LED3'] },
          }),
        },
      ],
    });
    // Then transition to phase=verify (no block_id/refs)
    emit('tool_result', {
      toolName: 'eda_sch_place',
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            block: { total: 3, phase: 'verify', next: '整页验收' },
          }),
        },
      ],
    });
    // Trigger before_provider_request with always mode to inspect injected anchor
    fs.writeFileSync(path.join(dir, 'agent-cot-config.json'), JSON.stringify({ mode: 'always' }), 'utf8');
    const payload = {
      max_tokens: 32768,
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'continue' },
      ],
    };
    let finalPayload = payload;
    for (const fn of handlers.get('before_provider_request') ?? []) {
      const r = fn(
        { payload: finalPayload },
        {
          cwd: dir,
          model: { id: 'm', api: 'openai-completions', provider: 'p', reasoning: true },
          thinkingLevel: 'high',
        },
      );
      if (r && typeof r === 'object' && 'messages' in r) finalPayload = r;
    }
    const injectedText = finalPayload.messages.map((m) => String(m.content ?? '')).join('\n');
    expect(injectedText).not.toContain('Block 3/3');
    expect(injectedText).not.toContain('R13');
    expect(injectedText).toContain('整页验收');
  });
});
