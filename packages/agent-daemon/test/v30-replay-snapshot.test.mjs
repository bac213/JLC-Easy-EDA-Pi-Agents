import { describe, expect, test } from 'bun:test';
import {
  CANVAS_SNAPSHOT_SCHEMA,
  captureCanvasReplaySnapshot,
  normalizeRawSnapshotToDocument,
} from '../src/runtime/replaySnapshot.js';
import { classifyApiEndpoint } from '../src/runtime/opsLedger.js';

describe('replaySnapshot (eda-canvas-snapshot/v1)', () => {
  test('normalizes PCB geometry in deterministic topological order and forces reverse=false', () => {
    const doc = normalizeRawSnapshotToDocument(
      {
        component_count: 2,
        outlines: [
          {
            points_mm: [
              [0, 0],
              [50, 0],
              [50, 80],
              [0, 80],
            ],
            line_width_mm: 0.2,
          },
        ],
        components: [{ ref: 'U1', x_mm: 20, y_mm: 30, rotation_deg: 90, layer: 1 }],
        tracks: [{ net: 'VCC', layer: 1, width_mm: 0.25, points_mm: [[1, 1], [10, 1]] }],
        vias: [{ net: 'GND', x_mm: 5, y_mm: 5, hole_mm: 0.3, diameter_mm: 0.6 }],
        pours: [
          {
            net: 'GND',
            layer: 2,
            points_mm: [
              [0, 0],
              [50, 0],
              [50, 80],
              [0, 80],
            ],
            fill_method: '90grid',
            preserve_silos: true,
            pour_name: 'GND_B',
            priority: 1,
            line_width_mm: 0.254,
          },
        ],
        silkTexts: [
          {
            layer: 3,
            x_mm: 10,
            y_mm: 10,
            text: 'GND',
            font_family: 'default',
            font_size_mm: 1.0,
            line_width_mm: 0.15,
            align_mode: 5,
            rotation_deg: 0,
            mirror: false,
            reverse: true,
          },
        ],
      },
      { easyedaVersion: '4.1.128', capturedAt: '2026-12-30T10:00:00.000Z' },
    );

    expect(doc.schema).toBe(CANVAS_SNAPSHOT_SCHEMA);
    expect(doc.easyeda_version).toBe('4.1.128');
    expect(doc.meta).toEqual({
      outline_count: 1,
      component_move_count: 1,
      track_count: 1,
      via_count: 1,
      pour_count: 1,
      silk_text_count: 1,
      component_count: 2,
      reverse_texts_normalized: 1,
    });
    expect(doc.native_ops.map((o) => o.op)).toEqual([
      'pcb.board_outline',
      'pcb.move_component',
      'pcb.add_track',
      'pcb.add_via',
      'pcb.add_pour',
      'pcb.add_silk_text',
    ]);
    const silk = doc.native_ops[5];
    expect(silk?.op).toBe('pcb.add_silk_text');
    if (silk?.op === 'pcb.add_silk_text') {
      expect(silk.reverse).toBe(false);
      expect(silk.original_reverse).toBe(true);
    }
  });

  test('captureCanvasReplaySnapshot prefers bridge.evalScript and unwraps envelope', async () => {
    let seenCode = '';
    const doc = await captureCanvasReplaySnapshot(
      {
        evalScript: async (code) => {
          seenCode = code;
          return {
            result: {
              value: {
                component_count: 1,
                outlines: [],
                components: [{ ref: 'R1', x_mm: 3, y_mm: 4, rotation_deg: 0, layer: 1 }],
                tracks: [],
                vias: [],
                pours: [],
                silkTexts: [],
              },
            },
          };
        },
      },
      { easyedaVersion: '4.1.128' },
    );
    expect(seenCode).toContain('pcb_PrimitivePour');
    expect(seenCode).toContain('pcb_PrimitiveComponent');
    expect(doc.meta.component_move_count).toBe(1);
    expect(doc.native_ops[0]).toEqual({
      op: 'pcb.move_component',
      ref: 'R1',
      x_mm: 3,
      y_mm: 4,
      rotation_deg: 0,
      layer: 1,
    });
  });

  test('captureCanvasReplaySnapshot throws when bridge has no script executor', async () => {
    await expect(captureCanvasReplaySnapshot({})).rejects.toThrow(/read-only CLI script/i);
  });

  test('opsLedger ignores read-only /api/eda/replay/snapshot endpoint', () => {
    expect(classifyApiEndpoint('POST', '/api/eda/replay/snapshot')).toEqual({
      track: false,
      category: 'other',
      mutating: false,
    });
  });
});
