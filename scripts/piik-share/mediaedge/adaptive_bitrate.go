package mediaedge

import "github.com/TNTcraftHIM/Piik/internal/app/nativecapture"

// The platform client uses the capture ceiling for the automatic setting.
// The ceiling is an encoder capability, never a measured connection budget.
func adaptiveNativeVideo(ceiling uint32) bool {
	return ceiling == nativecapture.ScreenShareVideoBitrateLimit
}

func NativeVideoInitialBitrate(ceiling uint32) int {
	if adaptiveNativeVideo(ceiling) {
		return defaultNativeSourceInitialBitrate
	}
	return int(ceiling)
}

func NativeAdaptiveStartupTargets() (lower, original uint32) {
	return defaultNativeSourceInitialBitrate / 4, defaultNativeSourceInitialBitrate * 85 / 100
}

func adaptiveOriginalStartupBudget(ceiling uint32) uint32 {
	if adaptiveNativeVideo(ceiling) {
		return defaultNativeSourceInitialBitrate
	}
	return 0
}

func applyAdaptiveNativeBitrate(bitrates []uint32, demands []outputDemand, hasLowerDemand bool) {
	if !adaptiveNativeVideo(bitrates[1]) {
		return
	}
	var budget int64
	for _, demand := range demands {
		budget = max(budget, demand.originalBudget)
	}
	lower, original := NativeAdaptiveStartupTargets()
	// Full-resolution viewers share this encoder. Leave room for audio,
	// packet headers and retransmissions within the strongest viewer's budget.
	if budget > 0 {
		ceiling := int64(bitrates[1])
		original = uint32(max(1000, min(budget-budget/100*15, ceiling)))
	}
	bitrates[1] = original
	if !hasLowerDemand {
		// Keep the standby output small while no viewer is using it.
		bitrates[0] = min(bitrates[0], lower)
	}
}

// Refresh the original layer once feedback has funded a substantially sharper
// frame. The transport still owns its estimate, pacing and encoder budget.
func (source *Source) refreshStartupReference(plan *OutputPlan) {
	if !adaptiveNativeVideo(source.outputBitrates[1]) {
		return
	}
	if !plan.Active[1] {
		source.startupRefreshSent = false
		return
	}
	_, initial := NativeAdaptiveStartupTargets()
	if source.startupRefreshSent || plan.Bitrates[1] < 2*initial {
		return
	}
	source.startupRefreshSent = true
	for _, layer := range plan.RecoveryLayers {
		if layer == 1 {
			return
		}
	}
	plan.RecoveryLayers = append(plan.RecoveryLayers, 1)
}
