package mediaedge

import (
	"bytes"
	"testing"
)

func TestPlatformShareGain(t *testing.T) {
	input := []byte{0, 64, 0, 192}
	for percent, want := range map[int][]byte{0: {0, 0, 0, 0}, 50: {0, 32, 0, 224}, 100: {0, 64, 0, 192}, 200: {255, 127, 0, 128}} {
		if got := sharePCM(input, percent); !bytes.Equal(got, want) {
			t.Fatalf("gain %d: %v", percent, got)
		}
	}
}
