// Blood owns generation and evaluation. The host owns the Wasm allocation.
// A page retains its four lanes for the life of its Wasm instance. The
// verifying station streams one bank at a time instead of retaining all.
const words = 262144
const stride = words * Int32Array.BYTES_PER_ELEMENT

export function banks(core, streaming = false) {
  const base = core.blood_alloc(streaming ? stride : 4 * stride, 16) >>> 0
  if (!base) throw Error('Not enough memory to prepare the experts.')
  const contents = []
  function load(bank) {
    if (!Number.isInteger(bank) || bank < 0 || bank >= 32) throw Error('Invalid expert')
    const lane = streaming ? 0 : bank % 4
    const address = base + lane * stride
    if (contents[lane] !== bank) {
      if (core.prepare_bank(address, words, bank) !== 1) throw Error('Expert initialization failed')
      contents[lane] = bank
    }
    return address
  }
  function prepare(page) {
    for (let lane = 0; lane < 4; lane++) load(4 * page + lane)
  }
  function evaluate(bank, input) {
    if (!Number.isInteger(input) || input < 0 || input > 65535) throw Error('Invalid input')
    return core.resident(load(bank), words, input)
  }
  if (evaluate(0, 7) !== -11088) throw Error('Resident expert check failed')
  return {prepare, evaluate}
}
