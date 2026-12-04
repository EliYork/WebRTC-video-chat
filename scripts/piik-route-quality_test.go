package route

import "testing"

func TestPlatformProbesSfuForOneDegradedViewer(t *testing.T) {
	routes := newController(3, Options{
		SfuEnabled:                  true,
		QualityConvergenceEnabled:   true,
		PerViewerSfuQualityFallback: true,
	})
	addViewer(routes, A, 0, nil)
	addViewer(routes, B, 0, nil)
	routes.hydrateEdge(A, peerEdge(HOST, "a_from_host"))
	routes.hydrateEdge(B, peerEdge(HOST, "b_from_host"))
	observeSenderState(routes, senderState{childPeerID: B, connectionID: "b_from_host", state: SenderQualityHealthy, acceptedAtMs: 100})
	for _, at := range []int64{100, 101} {
		observeSenderState(routes, senderState{childPeerID: A, connectionID: "a_from_host", state: SenderQualityDegraded, acceptedAtMs: at})
		noOperation(t, routes.Reconcile(at).Operation)
	}
	observeSenderState(routes, senderState{childPeerID: A, connectionID: "a_from_host", state: SenderQualityDegraded, acceptedAtMs: 102})
	operation := must(t, routes.Reconcile(103).Operation)
	eq(t, operation.ChildPeerID, A)
	eq(t, operation.Reason, DemandQualityConvergence)
	eq(t, operation.Candidates[0].Tuple, sfuTuple(PublicationCreate))

	begin := beginCandidate(t, routes, BeginInput{
		NowMs:                   104,
		ConnectionID:            "a_from_sfu",
		Reservation:             sfuCreateOverlap("sfu-edge", "sfu-publication", "host-overlap"),
		PublicationGeneration:   "publication_generation_12345678",
		PublicationConnectionID: "publication_connection_12345678",
		HostSessionID:           "host_session",
	})
	current := must(t, begin.Operation).Current
	guard := guardFor(A, current.Revision, "a_from_sfu")
	eq(t, routes.CandidateReady(guard, 105, nil, CandidateProof{}).Committed, false)
	eq(t, edgeOf(t, routes, A).ConnectionID, "a_from_host")
	eq(t, observePersistentSfuHealthy(t, routes, "publication_generation_12345678", current.Revision, 106).Committed, true)
	eq(t, edgeOf(t, routes, A).ConnectionID, "a_from_sfu")
	eq(t, edgeOf(t, routes, B).ConnectionID, "b_from_host")
}

func TestPlatformKeepsPeerOnlyViewerOnDirectRoute(t *testing.T) {
	routes := newController(3, Options{})
	addViewer(routes, A, 0, nil)
	routes.hydrateEdge(A, peerEdge(HOST, "a_from_host"))
	for _, at := range []int64{100, 101, 102} {
		result := observeSenderState(routes, senderState{
			childPeerID: A, connectionID: "a_from_host", state: SenderQualityDegraded, acceptedAtMs: at,
		})
		eq(t, result.Accepted, false)
	}
	noOperation(t, routes.Reconcile(103).Operation)
	eq(t, edgeOf(t, routes, A).ConnectionID, "a_from_host")
}

func TestPlatformHostCapIncludesOverlapAndLimitsRelayDepth(t *testing.T) {
	routes := newController(3, Options{HostCopyLimit: 1})
	addViewer(routes, A, 2, nil)
	addViewer(routes, B, 2, nil)
	addViewer(routes, C, 0, nil)
	routes.hydrateEdge(A, peerEdge(HOST, "a_from_host"))
	if routes.targetFits(HOST, B) || routes.planCandidate(B, CandidateTuple{Kind: UpstreamPeer, ParentPeerID: HOST, Transport: TransportDirect}) != nil {
		t.Fatal("user copy ceiling must also hold during preparation")
	}
	direct := CandidateTuple{Kind: UpstreamPeer, ParentPeerID: A, Transport: TransportDirect}
	plan := routes.planCandidate(B, direct)
	if plan == nil || !routes.candidateValid(B, *plan, nil) {
		t.Fatal("first viewer relay hop should fit")
	}
	routes.hydrateEdge(B, peerEdge(A, "b_from_a"))
	direct.ParentPeerID = B
	plan = routes.planCandidate(C, direct)
	if plan != nil && routes.candidateValid(C, *plan, nil) {
		t.Fatal("second viewer relay hop must not fit")
	}
}
