// The bound on what a signed-in person sends and gets through their one-context view.

// WHAT ONE CALL OF A PERSON METHOD CARRIES THROUGH A PERSON'S VIEW (../person-context.ts), each
// way: at most 8 MiB of JSON (the ceiling of one event, ../stream/stream.ts
// `EVENT_BODY_MAX_CHARS`, which is the bound on a message through the view).
// NO COUNT OF A PERSON'S CALLS since 4 Dec 2026. There was one, by the minute, at the view and at
// the context (120 a minute, then 1,200 from 3 Dec 2026, when 2 calls a second made a canvas a
// second and more late for a guest). Jonas, of guests on a meeting's page: "guests should be
// super privileged". Whom an app's answer lets onto a context
// (iterate/sdk `auth.personItx`) calls it as often as a member does; what holds a person back is
// the app's own word on who comes in (`admits`), and an owner's block.
export const PERSON_METHOD_MAX_CHARS = 8 * 1024 * 1024;
