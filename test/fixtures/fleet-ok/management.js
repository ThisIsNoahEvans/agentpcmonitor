// Fixture: a management module that would act on machines if reached.
export const calls = [];
export async function action({ body, role }) {
  calls.push(role);
  return { ran: body.op, role };
}
