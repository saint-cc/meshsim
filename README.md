# meshsim

A bipartite relay overlay simulator for [MeshChat](https://cyberchaos.online): clients on one side, relays on the other, with contact links between clients.

MeshChat is multi-relay and client-routed: anyone can run a relay, identity is not tied to a relay, relays never talk to each other, and a client that moves tells its contacts via `app:migrate`. Messages still travel through relays, so it is not a peer-to-peer mesh. meshsim exists to test that relay-migration behaviour (stale relay hints, buffering, SEEN restore) at a scale and speed a real deployment can't give.

It is a test and explanation aid, not a full model of the protocol.
