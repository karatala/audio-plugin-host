import { expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { probeVst3Plugin } from "../client/vst3-probe";
import { Vst3Session } from "../client/vst3-session";
import { Vst3ProcessError } from "../client/vst3-errors";
import { vst3AuxiliaryOutputs } from "../client/vst3-audio";

const host = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host.exe");
const plugin = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host-fixture.vst3");
const nativeTest = process.platform === "win32" ? test : test.skip;
const instrumentId = "52414348414E4154455354494E535452";
const effectId = "52414348414E41544553544546464543";
const midiInstrumentId = "ABCDEF019182FAEB596D636B73796E6A";
const noteIdInstrumentId = "52414348414E41544553544E4F544549";
const discreteInstrumentId = "56535456697461766974616C00000000";
const multiOutputInstrumentId = "52414348414E4154455354554C544F55";
const block = (samples: Float32Array) => ({ samples, samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true });

nativeTest("native repeated notes release the previous attack before the next same-key attack at the exact sample", async () => {
  for (const classId of [midiInstrumentId, instrumentId]) for (const reuseId of [false, true]) {
    const session = new Vst3Session(host, plugin, classId, 48000), reference = new Vst3Session(host, plugin, classId, 48000);
    try {
      await Promise.all([session.ready, reference.ready]);
      const note = (on: boolean, offset: number, noteId: number) => ({ on, offset, channel: 0, pitch: 69, noteId, velocity: on ? 1 : 0 });
      const initial = await reference.render({ ...block(new Float32Array(128)), notes: [note(true, 0, 1)] });
      const continued = await reference.render(block(new Float32Array(128)));
      const nextId = reuseId ? 1 : 2, lastId = reuseId ? 1 : 3;
      const actual = await session.render({ ...block(new Float32Array(512)), notes: [note(true, 0, 1), note(false, 64, 1), note(true, 64, nextId), note(false, 128, nextId), note(true, 128, lastId)] });
      expect(actual.subarray(0, 128)).toEqual(initial);
      expect(actual.subarray(128, 256)).toEqual(initial);
      expect(actual.subarray(256, 384)).toEqual(initial);
      expect(actual.subarray(384)).toEqual(continued);
      expect(await session.render({ ...block(new Float32Array(128)), notes: [note(false, 0, lastId)] })).toEqual(new Float32Array(128));
    } finally { session.dispose(); reference.dispose(); }
  }
});

nativeTest("native same-sample new-note expressions and zero-length releases keep their own attack ownership", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    const initial = [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }];
    await session.render({ ...block(new Float32Array(128)), notes: initial });
    const expected = await reference.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 2, velocity: 0.5 }] });
    const actual = await session.render({ ...block(new Float32Array(256)), notes: [{ on: false, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 0 }, { on: true, offset: 0, channel: 0, pitch: 69, noteId: 2, velocity: 1 }, { on: true, offset: 32, channel: 0, pitch: 72, noteId: 3, velocity: 1 }, { on: false, offset: 32, channel: 0, pitch: 72, noteId: 3, velocity: 0 }], controls: [{ kind: "volume", offset: 0, channel: 0, target: 1, value: 0 }, { kind: "volume", offset: 0, channel: 0, target: 2, value: 0.125 }, { kind: "volume", offset: 32, channel: 0, target: 3, value: 0.25 }] });
    expect(actual).toEqual(expected);
    expect(actual.subarray(64).some(value => value !== 0)).toBe(true);
  } finally { session.dispose(); reference.dispose(); }
});

nativeTest("verified key-based instruments release overlapping equal keys only after their last held owner", async () => {
  for (const classId of [midiInstrumentId, discreteInstrumentId]) for (const latestFirst of [false, true]) {
    const session = new Vst3Session(host, plugin, classId, 48000), reference = new Vst3Session(host, plugin, classId, 48000);
    try {
      await Promise.all([session.ready, reference.ready]);
      const note = (on: boolean, offset: number, noteId: number) => ({ on, offset, channel: 0, pitch: 69, noteId, velocity: on ? 1 : 0 });
      const early = latestFirst ? 2 : 1, last = latestFirst ? 1 : 2;
      const expected = await reference.render({ ...block(new Float32Array(512)), notes: [note(true, 0, 1), note(true, 32, 2), note(false, 192, 1), note(false, 192, 2)] });
      const actual = await session.render({ ...block(new Float32Array(512)), notes: [note(true, 0, 1), note(true, 32, 2), note(false, 64, early), note(false, 96, early), note(false, 192, last)] });
      expect(actual).toEqual(expected);
      expect(actual.subarray(128, 384).some(value => value !== 0)).toBe(true);
      expect(actual.subarray(384).every(value => value === 0)).toBe(true);
      expect(await session.render(block(new Float32Array(128)))).toEqual(new Float32Array(128));
    } finally { session.dispose(); reference.dispose(); }
  }
});

nativeTest("verified key-based overlap trains retain bounded PCM and finish without delayed note releases", async () => {
  const session = new Vst3Session(host, plugin, midiInstrumentId, 48000), reference = new Vst3Session(host, plugin, midiInstrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    const expected = await reference.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }] });
    for (let idx = 0; idx < 96; idx++) {
      const notes = [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: idx + 1, velocity: 1 }];
      if (idx > 0) notes.push({ on: false, offset: 64, channel: 0, pitch: 69, noteId: idx, velocity: 0 });
      expect(await session.render({ ...block(new Float32Array(256)), samplePosition: idx * 128, notes })).toEqual(expected);
    }
    const release = await session.render({ ...block(new Float32Array(256)), notes: [{ on: false, offset: 64, channel: 0, pitch: 69, noteId: 96, velocity: 0 }] });
    expect(release.subarray(0, 128).some(value => value !== 0)).toBe(true);
    expect(release.subarray(128).every(value => value === 0)).toBe(true);
    expect(await session.render(block(new Float32Array(256)))).toEqual(new Float32Array(256));
  } finally { session.dispose(); reference.dispose(); }
});

nativeTest("unknown and Note Expression instruments retain independent same-key Note Off timing", async () => {
  for (const classId of [instrumentId, noteIdInstrumentId]) {
    const session = new Vst3Session(host, plugin, classId, 48000), first = new Vst3Session(host, plugin, classId, 48000), second = new Vst3Session(host, plugin, classId, 48000);
    try {
      await Promise.all([session.ready, first.ready, second.ready]);
      const firstNotes = [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }, { on: false, offset: 64, channel: 0, pitch: 69, noteId: 1, velocity: 0 }];
      const secondNotes = [{ on: true, offset: 32, channel: 0, pitch: 69, noteId: 2, velocity: 0.5 }, { on: false, offset: 192, channel: 0, pitch: 69, noteId: 2, velocity: 0 }];
      const firstPcm = await first.render({ ...block(new Float32Array(512)), notes: firstNotes }), secondPcm = await second.render({ ...block(new Float32Array(512)), notes: secondNotes });
      const actual = await session.render({ ...block(new Float32Array(512)), notes: firstNotes.concat(secondNotes) });
      for (let idx = 0; idx < actual.length; idx++) expect(actual[idx]).toBeCloseTo(firstPcm[idx] + secondPcm[idx], 6);
      if (classId === noteIdInstrumentId) expect(await session.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: false });
    } finally { session.dispose(); first.dispose(); second.dispose(); }
  }
});

nativeTest("native VST3 maps MIDI and applies expressions to independent notes at their offsets", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000), first = new Vst3Session(host, plugin, instrumentId, 48000), second = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, first.ready, second.ready]);
    const firstReference = await first.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 72, noteId: 1, velocity: 1, tuning: 25 }] });
    const secondReference = await second.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 65, noteId: 1, velocity: 1 }] });
    const samples = await session.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 7, velocity: 1, tuning: 25 }, { on: true, offset: 0, channel: 0, pitch: 64, noteId: 8, velocity: 1 }, { on: false, offset: 96, channel: 0, pitch: 64, noteId: 8, velocity: 0 }], controls: [{ kind: "midi", offset: 0, channel: 0, target: 1, value: 0.5 }, { kind: "midi", offset: 0, channel: 0, target: 129, value: 0.75 }, { kind: "tuning", offset: 0, channel: 0, target: 7, value: 0.5 + 2 / 240 }, { kind: "volume", offset: 32, channel: 0, target: 7, value: 0 }] });
    for (let idx = 0; idx < samples.length; idx++) expect(samples[idx]).toBeCloseTo(2 * ((idx < 64 ? firstReference[idx] : 0) + (idx < 192 ? secondReference[idx] : 0)), 6);
  } finally { session.dispose(); first.dispose(); second.dispose(); }
});

nativeTest("native VST3 ignores unsupported controls while retaining attacks, releases and the same process", async () => {
  for (const classId of [instrumentId, midiInstrumentId]) {
    const session = new Vst3Session(host, plugin, classId, 48000), reference = new Vst3Session(host, plugin, classId, 48000);
    try {
      await Promise.all([session.ready, reference.ready]);
      const unsupportedChannel = classId === midiInstrumentId ? 0 : 1;
      const attack = { ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 7, velocity: 1 }] };
      const sounding = await session.render({ ...attack, controls: [{ kind: "volume", offset: 32, channel: unsupportedChannel, target: 7, value: 0 }, { kind: "tuning", offset: 48, channel: unsupportedChannel, target: 7, value: 0.5 + 8 / 240 }, { kind: "midi", offset: 64, channel: 1, target: 129, value: 0.875 }, { kind: "pitch", offset: 80, channel: 0, target: 12000, value: 0.5 + 40 / 240 }] });
      expect(sounding).toEqual(await reference.render(attack));
      expect(sounding.subarray(192).some(value => value !== 0)).toBe(true);
      const release = { ...block(new Float32Array(256)), samplePosition: 128, notes: [{ on: false, offset: 64, channel: 0, pitch: 69, noteId: 7, velocity: 0 }] };
      const released = await session.render(release);
      expect(released).toEqual(await reference.render(release));
      expect(released.subarray(0, 128).some(value => value !== 0)).toBe(true);
      expect(released.subarray(128).every(value => value === 0)).toBe(true);
      expect(await session.render({ ...attack, samplePosition: 256 })).toEqual(await reference.render({ ...attack, samplePosition: 256 }));
      expect(await session.pitchCapabilities()).toEqual(await reference.pitchCapabilities());
    } finally { session.dispose(); reference.dispose(); }
  }
});

nativeTest("native VST3 renders semitone bends through a verified nonlinear MIDI range without Note Expression", async () => {
  const session = new Vst3Session(host, plugin, midiInstrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    expect(await session.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: true });
    expect(await reference.pitchCapabilities()).toEqual({ noteTuning: true, channelPitch: false });
    const notes = [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 7, velocity: 1 }];
    const expected = await reference.render({ ...block(new Float32Array(256)), notes, controls: [{ kind: "tuning", offset: 32, channel: 0, target: 7, value: 0.5 + 7 / 240 }, { kind: "tuning", offset: 64, channel: 0, target: 7, value: 0.5 - 3 / 240 }, { kind: "tuning", offset: 96, channel: 0, target: 7, value: 0.5 }] });
    const actual = await session.render({ ...block(new Float32Array(256)), notes, controls: [{ kind: "pitch", offset: 32, channel: 0, target: 1600, value: 0.5 + 7 / 240 }, { kind: "pitch", offset: 64, channel: 0, target: 1600, value: 0.5 - 3 / 240 }, { kind: "pitch", offset: 96, channel: 0, target: 1600, value: 0.5 }] });
    for (let idx = 0; idx < actual.length; idx++) expect(actual[idx]).toBeCloseTo(expected[idx], 6);
    expect((await session.parameters()).find(parameter => parameter.id === 676106116)!.value).toBeCloseTo(256 / 576, 12);
    await session.reset();
    expect(await session.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: true });
    await session.render({ ...block(new Float32Array(128)), controls: [{ kind: "pitch", offset: 0, channel: 0, target: 12000, value: 0.5 + 2 / 240 }] });
    expect((await session.parameters()).find(parameter => parameter.id === 676106116)!.value).toBe(1);
    await reference.reset();
    const nextAttack = { ...block(new Float32Array(128)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 8, velocity: 1 }] };
    expect(await session.render({ ...nextAttack, controls: [{ kind: "pitch", offset: 0, channel: 0, target: 12000, value: 0.5 + 25 / 240 }] })).toEqual(await reference.render(nextAttack));
    expect((await session.parameters()).find(parameter => parameter.id === 676106116)!.value).toBe(1);
  } finally { session.dispose(); reference.dispose(); }
});

nativeTest("native VST3 host discovers instrument and effect classes without starting audio", async () => {
  const classes = await probeVst3Plugin(host, plugin);
    expect(classes.map(entry => entry.id)).toEqual([instrumentId, effectId, midiInstrumentId, discreteInstrumentId, noteIdInstrumentId, multiOutputInstrumentId]);
  expect(classes[0].category).toContain("Instrument");
});

nativeTest("native VST3 verifies discrete pitch labels without a string parser and ignores MPE or member-channel guesses", async () => {
  const session = new Vst3Session(host, plugin, discreteInstrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000), member = new Vst3Session(host, plugin, discreteInstrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready, member.ready]);
    expect(await session.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: true });
    const expected = await reference.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 74, noteId: 1, velocity: 1 }] });
    const actual = await session.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }], controls: [{ kind: "pitch", offset: 0, channel: 0, target: 1600, value: 0.5 + 5 / 240 }] });
    for (let idx = 0; idx < actual.length; idx++) expect(actual[idx]).toBeCloseTo(expected[idx], 6);
    expect((await session.parameters()).find(parameter => parameter.id === 51602)!.value).toBeCloseTo(16 / 48, 12);
    await session.setParameter(52567, 1);
    expect(await session.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: false });
    await session.render({ ...block(new Float32Array(128)), controls: [{ kind: "pitch", offset: 0, channel: 0, target: 1600, value: 0.5 }] });
    expect((await session.parameters()).find(parameter => parameter.id === 52567)!.value).toBe(1);
    expect((await session.parameters()).find(parameter => parameter.id === 51602)!.value).toBeCloseTo(16 / 48, 12);
    const unbent = { ...block(new Float32Array(128)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 9, velocity: 1 }] };
    await reference.reset();
    expect(await member.render({ ...unbent, controls: [{ kind: "pitch", offset: 0, channel: 1, target: 1600, value: 0.5 + 5 / 240 }] })).toEqual(await reference.render(unbent));
    expect(await member.pitchCapabilities()).toEqual({ noteTuning: false, channelPitch: true });
  } finally { session.dispose(); reference.dispose(); member.dispose(); }
});

nativeTest("native VST3 state load clears deferred DSP state before the first attack without advancing audio", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    const saved = await session.save();
    await session.setParameter(17, 0.75);
    await session.load(saved);
    expect(await session.save()).toEqual(saved);
    const attack = { ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }] };
    expect(await session.render(attack)).toEqual(await reference.render(attack));
    const continuation = { ...block(new Float32Array(256)), samplePosition: 128, quarterPosition: 128 / 48000 * 2 };
    const actual = await session.render(continuation), expected = await reference.render(continuation);
    expect(actual).toEqual(expected);
    expect(actual.some(value => value !== 0)).toBe(true);
  } finally { session.dispose(); reference.dispose(); }
});

nativeTest("native VST3 effect processes stereo and restores independent instance state", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    expect(await session.ready).toBe(0);
    const samples = Float32Array.from({ length: 512 }, (_, idx) => (idx % 31 - 15) / 16);
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.25);
    const changed = new Uint8Array(8); new DataView(changed.buffer).setFloat32(0, 0.5, true);
    await session.load({ component: changed, controller: new Uint8Array() });
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.5));
    await session.load(saved);
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    await expect(session.render(block(new Float32Array(1)))).rejects.toThrow("stereo frames");
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    const automated = await session.render({ ...block(new Float32Array(512).fill(1)), parameters: [{ id: 17, offset: 32, value: 0.75 }] });
    expect(automated.subarray(0, 64).every(value => value === 0.25)).toBe(true);
    expect(automated.subarray(64).every(value => value === 0.75)).toBe(true);
  } finally { session.dispose(); }
});

nativeTest("native VST3 state reports its actual restored latency and detects a later change", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    expect(await session.ready).toBe(0);
    const changed = new Uint8Array(8), view = new DataView(changed.buffer);
    view.setFloat32(0, 0.5, true); view.setUint32(4, 64, true);
    await session.load({ component: changed, controller: new Uint8Array() });
    expect(session.latencySamples).toBe(64);
    const samples = Float32Array.from({ length: 256 }, (_, idx) => idx / 512);
    const rendered = await session.render(block(samples));
    expect(rendered.subarray(0, 128).every(value => value === 0)).toBe(true);
    expect(rendered.subarray(128)).toEqual(samples.subarray(0, 128).map(value => value * 0.5));
    view.setUint32(4, 0, true); await session.load({ component: changed, controller: new Uint8Array() });
    expect(session.latencySamples).toBe(0);
    await expect(session.render({ ...block(samples), parameters: [{ id: 19, offset: 0, value: 0.5 }] })).rejects.toThrow("changed its audio delay");
  } finally { session.dispose(); }
});

nativeTest("native VST3 instrument retains sample offsets and rejects an unavailable class", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 44100);
  try {
    await session.ready;
    const samples = await session.render({ ...block(new Float32Array(512)), notes: [{ on: true, offset: 32, channel: 0, pitch: 69, noteId: 7, velocity: 0.8 }, { on: false, offset: 96, channel: 0, pitch: 69, noteId: 7, velocity: 0 }] });
    expect(samples.subarray(0, 64).every(value => value === 0)).toBe(true);
    expect(samples.subarray(66, 192).some(value => Math.abs(value) > 0.01)).toBe(true);
    expect(samples.subarray(192).every(value => value === 0)).toBe(true);
  } finally { session.dispose(); }
  const missing = new Vst3Session(host, plugin, "0".repeat(32), 44100);
  try { await expect(missing.ready).rejects.toThrow("Cannot start"); }
  finally { missing.dispose(); }
});

nativeTest("native parameter edits reach the same processor and save without advancing audio", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready;
    const parameters = await session.parameters();
    expect(parameters.find(parameter => parameter.id === 17)).toMatchObject({ title: "Gain", value: 0.25, defaultValue: 0.25, stepCount: 0 });
    expect(parameters.find(parameter => parameter.id === 20)!.flags & 2).toBe(2);
    await session.setParameter(17, 0.5);
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.5);
    const samples = new Float32Array(128).fill(1);
    const [rendered, details] = await Promise.all([session.render(block(samples)), session.parameters()]);
    expect(rendered).toEqual(samples.map(value => value * 0.5));
    expect(details.find(parameter => parameter.id === 17)!.value).toBe(0.5);
    await expect(session.setParameter(17, 2)).rejects.toThrow("0 to 1");
    expect((await session.parameters()).find(parameter => parameter.id === 17)!.value).toBe(0.5);
  } finally { session.dispose(); }
});

nativeTest("native reset clears held notes and effect delay without replacing saved settings", async () => {
  const instrument = new Vst3Session(host, plugin, instrumentId, 48000), effect = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await Promise.all([instrument.ready, effect.ready]);
    await instrument.setParameter(17, 0.5);
    const sounding = await instrument.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }] });
    expect(sounding.some(value => value !== 0)).toBe(true);
    const instrumentState = await instrument.save();
    await instrument.reset();
    expect(await instrument.save()).toEqual(instrumentState);
    expect(await instrument.render(block(new Float32Array(256)))).toEqual(new Float32Array(256));
    const attack = { ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 2, velocity: 1 }] };
    expect(await instrument.render(attack)).toEqual(sounding);
    const component = new Uint8Array(8), view = new DataView(component.buffer); view.setFloat32(0, 0.75, true); view.setUint32(4, 31, true);
    await effect.load({ component, controller: new Uint8Array() });
    await effect.render(block(new Float32Array(128).fill(1)));
    const effectState = await effect.save();
    await effect.reset();
    expect(effect.latencySamples).toBe(31); expect(await effect.save()).toEqual(effectState);
    expect(await effect.render(block(new Float32Array(128)))).toEqual(new Float32Array(128));
    const output = await effect.render(block(new Float32Array(128).fill(1)));
    expect(output.subarray(0, 62)).toEqual(new Float32Array(62)); expect(output.subarray(62)).toEqual(new Float32Array(66).fill(0.75));
  } finally { instrument.dispose(); effect.dispose(); }
});

nativeTest("native reset retains the open editor attachment and flushes its last parameter edit", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready; await session.editor("open"); await Bun.sleep(100);
    const before = await session.editor("status"), details = await session.parameters();
    const attachments = details.find(parameter => parameter.id === 21)!.value;
    expect(attachments).toBe(0.01); expect(details.find(parameter => parameter.id === 20)!.value).toBe(1);
    await session.setParameter(17, 0.5);
    await session.reset();
    expect(await session.editor("status")).toEqual({ open: true, revision: before.revision + 1 });
    const after = await session.parameters();
    expect(after.find(parameter => parameter.id === 21)!.value).toBe(attachments); expect(after.find(parameter => parameter.id === 20)!.value).toBe(1);
    expect(new DataView((await session.save()).component.buffer).getFloat32(0, true)).toBe(0.5);
    expect(await session.render(block(new Float32Array(64).fill(1)))).toEqual(new Float32Array(64).fill(0.5));
  } finally { session.dispose(); }
});

nativeTest("a terminated host or stalled response leaves another plugin process usable", async () => {
  for (const mode of ["exit", "stall"] as const) {
    const failed = new Vst3Session(host, plugin, effectId, 48000), healthy = new Vst3Session(host, plugin, effectId, 48000);
    const originalTimeout = globalThis.setTimeout;
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      await Promise.all([failed.ready, healthy.ready]);
      // Control only this host's process/pipe; do not add fault behavior to the plugin fixture.
      child = Reflect.get(failed, "child") as ChildProcessWithoutNullStreams;
      const exited = once(child, "exit");
      if (mode === "exit") {
        child.kill(); await exited;
        await expect(failed.reset()).rejects.toBeInstanceOf(Vst3ProcessError);
      } else {
        child.stdout.pause();
        let responseDeadline = 0;
        globalThis.setTimeout = ((handler, delay, ...parameters) => { if (delay === 30000) responseDeadline = delay; return originalTimeout(handler, delay === 30000 ? 20 : delay, ...parameters); }) as typeof setTimeout;
        const failure = await failed.reset().catch(error => error);
        expect(failure).toBeInstanceOf(Vst3ProcessError); expect(failure.message).toContain("did not respond within 30 seconds");
        globalThis.setTimeout = originalTimeout; child.stdout.resume();
        await exited; expect(responseDeadline).toBe(30000);
      }
      const input = new Float32Array(128).fill(1);
      expect(await healthy.render(block(input))).toEqual(input.map(value => value * 0.25));
      await healthy.reset();
      expect(await healthy.render(block(input))).toEqual(input.map(value => value * 0.25));
    } finally { globalThis.setTimeout = originalTimeout; child?.stdout.resume(); failed.dispose(); healthy.dispose(); }
  }
});

nativeTest("native plugin window pumps idle events, forwards edits, resizes and detaches without closing audio", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready;
    expect((await session.editor("open")).open).toBe(true);
    await Bun.sleep(100);
    const status = await session.editor("status");
    expect(status.open).toBe(true); expect(status.revision).toBeGreaterThan(0);
    const parameters = await session.parameters();
    expect(parameters.find(parameter => parameter.id === 17)!.value).toBe(0.75);
    expect(parameters.find(parameter => parameter.id === 20)!.value).toBe(1);
    expect(await session.render(block(new Float32Array(64).fill(1)))).toEqual(new Float32Array(64).fill(0.75));
    expect((await session.editor("open")).revision).toBe(status.revision);
    expect((await session.editor("close")).open).toBe(false);
    expect((await session.parameters()).find(parameter => parameter.id === 20)!.value).toBe(0);
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.75);
    expect(await session.render(block(new Float32Array(64).fill(1)))).toEqual(new Float32Array(64).fill(0.75));
  } finally { session.dispose(); }
});

nativeTest("native reset sends retained note releases before a new same-key attack without hidden frames", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    await session.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }] });
    const saved = await session.save();
    await session.reset();
    await session.reset();
    expect(await session.save()).toEqual(saved);
    const attack = { ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 2, velocity: 0.5 }] };
    expect(await session.render(attack)).toEqual(await reference.render(attack));
    expect(await session.render(block(new Float32Array(256)))).toEqual(await reference.render(block(new Float32Array(256))));
    await session.reset();
    expect(await session.render(block(new Float32Array(256)))).toEqual(new Float32Array(256));
  } finally { session.dispose(); reference.dispose(); }
});

nativeTest("native additional instrument outputs are reported and returned in report order after the main output", async () => {
  const session = new Vst3Session(host, plugin, multiOutputInstrumentId, 48000), reference = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, reference.ready]);
    expect(session.audioInputBuses.filter(bus => bus.kind === "output")).toEqual([{ index: 1, name: "Snare", channels: 2, kind: "output" }, { index: 2, name: "Kick", channels: 1, kind: "output" }]);
    expect(reference.audioInputBuses.some(bus => bus.kind === "output")).toBe(false);
    const notes = [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 1, velocity: 1 }];
    const expected = await reference.render({ ...block(new Float32Array(256)), notes });
    const actual = await session.render({ ...block(new Float32Array(256)), notes });
    expect(actual).toEqual(expected);
    expect(expected.some(value => value !== 0)).toBe(true);
    expect(vst3AuxiliaryOutputs(actual)).toEqual([{ busIndex: 1, samples: Float32Array.from(expected, value => value * 2) }, { busIndex: 2, samples: Float32Array.from(expected, value => value * 0.5) }]);
    await session.reset();
    expect(session.audioInputBuses.filter(bus => bus.kind === "output").map(bus => bus.index)).toEqual([1, 2]);
    expect(vst3AuxiliaryOutputs(await session.render(block(new Float32Array(128)))).map(output => output.busIndex)).toEqual([1, 2]);
  } finally { session.dispose(); reference.dispose(); }
});