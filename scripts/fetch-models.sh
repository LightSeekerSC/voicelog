#!/usr/bin/env bash
# Downloads the free speech models into models-src, checks them, and packs them into app/models.
# Needs Python with the onnx package (pip install onnx).
# Only needed to rebuild: app/models already holds everything the app uses.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-models-src}"; mkdir -p "$OUT"; TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
B=https://github.com/k2-fsa/sherpa-onnx/releases/download
get() { curl -fsSL --retry 4 -o "$2" "$B/$1"; }
get asr-models/sherpa-onnx-moonshine-tiny-en-int8.tar.bz2 "$TMP/speech.tar.bz2" & a=$!
get asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2 "$TMP/best.tar.bz2" & e=$!
get speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 "$TMP/turns.tar.bz2" & b=$!
get asr-models/silero_vad_v5.onnx "$OUT/activity.onnx" & c=$!
get speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx "$OUT/voiceprint.onnx" & d=$!
for p in $a $b $c $d $e; do wait "$p"; done
for t in speech turns best; do mkdir "$TMP/$t"; tar xjf "$TMP/$t.tar.bz2" -C "$TMP/$t" --strip-components 1; done
cp "$TMP/speech/preprocess.onnx" "$OUT/speech-preprocess.onnx"
cp "$TMP/speech/encode.int8.onnx" "$OUT/speech-encode.onnx"
cp "$TMP/speech/uncached_decode.int8.onnx" "$OUT/speech-first.onnx"
cp "$TMP/speech/cached_decode.int8.onnx" "$OUT/speech-next.onnx"
cp "$TMP/speech/tokens.txt" "$OUT/speech-tokens.txt"
P=$(dirname "$(find "$TMP/best" -name encoder.int8.onnx)")
cp "$P/decoder.int8.onnx" "$OUT/best-decoder.onnx"; cp "$P/joiner.int8.onnx" "$OUT/best-joiner.onnx"; cp "$P/tokens.txt" "$OUT/best-tokens.txt"
# Weights in their own file: the phone then never holds two copies of them once loaded.
python3 - "$P/encoder.int8.onnx" "$TMP" "$OUT" <<'PY'
import onnx, shutil, sys
src, tmp, out = sys.argv[1:]
onnx.save_model(onnx.load(src), f'{tmp}/e.onnx', save_as_external_data=True, all_tensors_to_one_file=True, location='encoder.weights', size_threshold=1024)
shutil.copy(f'{tmp}/e.onnx', f'{out}/best-encoder.onnx'); shutil.copy(f'{tmp}/encoder.weights', f'{out}/best-weights.data')
PY
cp "$TMP/turns/model.onnx" "$OUT/turns.onnx"
python3 - "$OUT" <<'PY'
import hashlib, json, os, sys
bad = [f['name'] for f in json.load(open('app/models/models.json'))['files']
       if hashlib.sha256(open(os.path.join(sys.argv[1], f['name']), 'rb').read()).hexdigest() != f['sha256']]
sys.exit(f'Checksum mismatch: {bad}') if bad else print('All models downloaded and verified.')
PY
[ $# -gt 0 ] || python3 scripts/pack-models.py
