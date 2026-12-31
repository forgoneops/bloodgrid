# Stories260K verification

[Blood decoder revision](https://github.com/forgoneops/caesar-matrix/commit/bb9f5b15a74753d67a34877d51bdbdbca47e8cef) · [Upstream reference](https://github.com/karpathy/llama2.c/blob/master/test_all.py) · [Public input files](https://huggingface.co/karpathy/tinyllamas/tree/main/stories260K)

## Reproduce locally

From the repository root on Linux x86-64, use Blood 0.0.26 and Node 26 with the checked-in `matrix.wasm`. Place the two files from the public input directory in a separate, trusted directory. Keep them unchanged throughout the run. The verifier never downloads them and uses only loopback for inference.

```sh
BLOOD_JOBS=1 blood build matrix.main --opt 1 --offline -o matrix
MATRIX_NATIVE=./matrix node verify-stories.mjs /path/to/stories260K
```

The verifier checks file sizes and SHA-256 first. It runs native greedy decoding from BOS, starts a temporary station and dispatches feed-forward layers to two independent Wasm instances. Success prints a single JSON summary with `reference:true`, `tokens:200`, `checks:1000` and `commits:1`. A mismatch exits nonzero. No model output or invitation is needed in a bug report.

| Input | SHA-256 |
| --- | --- |
| `stories260K.bin` | `b0a507e7ad0f626624f17112325e66691f9076d622e1d3274d103d00299f2696` |
| `tok512.bin` | `037cb335abb25d1fa9e8ecae30ed2a3a8ace9302862ebcdc05d51a6bbb10c312` |
| Upstream `expected_stdout`, 464 bytes without the extra CLI newline | `beeb5cb46785efee81a8545300b31e396b595e5ce6f3b77db201545501981d14` |

## Observed result

Both clients reported the same committed generation, not two independent generations. The 200 IDs matched native Blood; all three decoded strings matched the upstream digest. The station checked 1,000 projections with no corrections or takeovers.

| Participant | Resident weight bytes | Loads | Reuses |
| --- | ---: | ---: | ---: |
| Station | 379,648 | n/a | n/a |
| Three-layer client | 396,288 | 3 | 597 |
| Two-layer client | 264,192 | 2 | 398 |

The station served 660,480 bytes of FFN weights and requested 132,096,000 bytes of weight ranges for strict verification. These are payload counters, not process RSS, physical disk reads or network throughput. This dense model does not establish sparse MoE scaling, acceleration or Safari compatibility. Generic `--dense` remains loopback-only. The separate `--stories260k` preset accepts only the pinned public pair. Append `--stories260k` to the verification command to exercise the preset over loopback. This path also matched 200 tokens, 1,000 strict checks, five layer loads and 995 reuses across the two clients. A same-size wrong checkpoint, custom prompt and sampled mode were rejected. No physical devices participated.

## Native memory

The verifier also requires `llama --stream-ffn` to match the full native JSON, including winning logits. In one Linux Stories260K run (BOS, 200 steps, same binary and CPU affinity), sampled `/proc/<pid>/status` VmHWM was 4,948 KiB for full loading and 3,712 KiB for streaming. Observed wall time including startup was 65 ms versus 91 ms. Samples were taken about every 2 ms and may miss the last allocation. The full path also temporarily decodes the checkpoint from bytes. This is neither a steady-state memory guarantee nor a measurement of filesystem cache, aggregate device RAM or large-model performance. Streaming trades repeated reads for less resident data.

### All-weight streaming

The verifier now also compares `--stream-all` with full native JSON. A separate single-pass Stories260K comparison using the same Linux sampling method and 200 BOS steps returned identical JSON across all three modes:

| Mode | Sampled peak RSS (KiB) | Wall time including startup (ms) |
| --- | ---: | ---: |
| Full | 4,992 | 73 |
| FFN only streamed | 3,636 | 102 |
| All weights streamed | 3,320 | 129 |

The small fixture measures process footprint, not free system memory. These timings include warm-cache effects and are not estimates for larger models. The two-client preset still passed 1,000 strict checks; it does not use the local all-weight option.

## Updating evidence

When changing the decoder, tokenizer, station protocol or Wasm bindings, run the relevant check and update its instructions and measured scope in the same change. Keep the last verified revision visible if a new run is unavailable. Never commit model files, private links, generated text or raw local reports. Record device results separately from loopback tests.
