# meshsim

A bipartite relay overlay simulator for [MeshChat](https://meshchat.cyberchaos.online): clients on one side, relays on the other, with contact links between clients.

MeshChat is semi-decentralised: anyone can run a relay, clients pick their own, and a client that moves tells its contacts via `app:migrate`. meshsim exists to test that relay-migration behaviour (stale relay hints, buffering, SEEN restore) at a scale and speed a real deployment can't give.

It is a test and explanation aid, not a full model of the protocol.
