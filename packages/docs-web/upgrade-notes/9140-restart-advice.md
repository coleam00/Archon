## Attention and refusals name a restart only when it is accepted (issue 9140)

**What breaks.** Some fields that announce a restart are now absent where the restart was refused:

- On an attention item of kind `stopped` or `run_failed`, `restart` is absent for a run whose
  recorded workflow source cannot be read. `restartable` is absent there too. They were `"record"`
  and `true`.
- On a `stopped` item for a sub-run, `restart` is absent. It was `"record"`.
- On a refused resume of a sub-run (`checkout_released`, `checkout_missing`), `restartCommand` is
  absent when the parent's record refuses a restart, or when the parent could not be read.

**What to do.** In a script that reads these fields, offer a restart only when `restart` is
`"record"`, not whenever it is neither `"binding"` nor `"operator"`. Without `restartCommand`, show the
refusal's `message`: it says what starts the work again.
