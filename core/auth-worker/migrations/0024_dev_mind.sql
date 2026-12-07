-- WHETHER THIS MIND MAY BE A DEV MIND (src/dev-mind.ts). One row, written once: at the first
-- sign-in under the config's `devMind`, and never changed. 1 when no passkey had been added to the
-- mind then, so a mind that anyone ever entered with a passkey keeps 0. Times are epoch ms.
create table dev_mind (
  id integer primary key check (id = 1),
  allowed integer not null,
  decided_at integer not null
);
