package nativehost

import (
	"context"

	"github.com/TNTcraftHIM/Piik/internal/app/mediaedge"
	"github.com/TNTcraftHIM/Piik/internal/app/nativecapture"
)

func startAdaptiveCaptureVideo(ctx context.Context, executable string, options nativecapture.VideoOptions) (*nativecapture.Stream, error) {
	stream, err := nativecapture.StartVideo(ctx, executable, options)
	if err != nil || options.Profile.Bitrate != nativecapture.ScreenShareVideoBitrateLimit {
		return stream, err
	}
	// Prime both outputs before the first keyframe can be queued for viewers.
	// Keep the worker's declared ceilings so later feedback can raise the rate.
	lower, original := mediaedge.NativeAdaptiveStartupTargets()
	for layer, target := range [...]uint32{lower, original} {
		if err := stream.SetOutputBitrate(layer, target); err != nil {
			_ = stream.Close()
			return nil, err
		}
	}
	return stream, nil
}
