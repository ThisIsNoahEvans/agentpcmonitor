// Fixture fleet module used by transport tests.
let actions = 0;
export async function collect({ pc, now }) {
  return { probedHost: pc.hostname, at: now };
}
export async function sample({ snapshot, now, dataDir, notify }) {
  return { pcs: snapshot.pcs.length, ids: snapshot.pcs.map((p) => p.id), hasDataDir: typeof dataDir === 'string', hasNotify: typeof notify === 'function', now };
}
export async function action({ body, role, send, snapshot }) {
  actions += 1;
  if (body.op === 'whoami') return { role, actions, pcs: snapshot?.pcs?.length ?? 0 };
  if (body.op === 'remote') {
    if (role !== 'admin') { const e = new Error('Admins only'); e.status = 403; throw e; }
    return { reply: await send(body.pcId, { echo: body.echo }) };
  }
  const e = new Error('Unknown op'); e.status = 400; throw e;
}
export async function execute({ payload }) {
  return { echoed: payload.echo };
}
