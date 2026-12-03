package mediaedge

import (
	"slices"
	"testing"

	"github.com/TNTcraftHIM/Piik/internal/app/nativecapture"
)

func TestAdaptiveNativeBitrateStartsSmallAndFollowsRemoteBudget(t *testing.T) {
	ceiling := uint32(nativecapture.ScreenShareVideoBitrateLimit)
	if seed := NativeVideoInitialBitrate(ceiling); seed != 3_000_000 {
		t.Fatalf("adaptive transport seeded at %d", seed)
	}
	for _, tt := range []struct {
		name          string
		demands       []outputDemand
		hasLower      bool
		lower, higher uint32
	}{
		{"preview only", []outputDemand{{active: true, original: true}}, false, 750_000, 2_550_000},
		{"remote recovers", []outputDemand{{originalBudget: 20_000_000}, {originalBudget: 7_000_000}}, true, 1_800_000, 17_000_000},
		{"remote congested", []outputDemand{{originalBudget: 950_000}}, true, 1_800_000, 807_500},
		{"remote estimate above encoder ceiling", []outputDemand{{originalBudget: 1_000_000_000}}, true, 1_800_000, ceiling},
	} {
		t.Run(tt.name, func(t *testing.T) {
			bitrates := []uint32{1_800_000, ceiling, 600_000}
			applyAdaptiveNativeBitrate(bitrates, tt.demands, tt.hasLower)
			if want := []uint32{tt.lower, tt.higher, 600_000}; !slices.Equal(bitrates, want) {
				t.Fatalf("bitrates = %v, want %v", bitrates, want)
			}
		})
	}
}

func TestManualNativeBitrateRetainsItsExistingBehavior(t *testing.T) {
	if seed := NativeVideoInitialBitrate(6_000_000); seed != 6_000_000 {
		t.Fatalf("manual transport seeded at %d", seed)
	}
	bitrates := []uint32{1_500_000, 6_000_000}
	applyAdaptiveNativeBitrate(bitrates, []outputDemand{{originalBudget: 950_000}}, true)
	if !slices.Equal(bitrates, []uint32{1_500_000, 6_000_000}) {
		t.Fatalf("manual encoder targets changed: %v", bitrates)
	}
}

func TestAdaptiveStartupRefreshUsesConfirmedBudgetOnce(t *testing.T) {
	source := Source{outputBitrates: []uint32{0, nativecapture.ScreenShareVideoBitrateLimit}}
	_, initial := NativeAdaptiveStartupTargets()
	plan := OutputPlan{Active: []bool{false, true}, Bitrates: []uint32{0, initial}}
	source.refreshStartupReference(&plan)
	if len(plan.RecoveryLayers) != 0 {
		t.Fatal("requested an unfunded refresh")
	}
	plan.Bitrates[1] *= 2
	source.refreshStartupReference(&plan)
	source.refreshStartupReference(&plan)
	if len(plan.RecoveryLayers) != 1 || plan.RecoveryLayers[0] != 1 {
		t.Fatal(plan.RecoveryLayers)
	}
}
