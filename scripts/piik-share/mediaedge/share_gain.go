package mediaedge

import "encoding/binary"

// gainOffset leaves the zero-value source at unity. Relay packets bypass PCM.
func (source *AudioSource) SetShareGain(percent int) bool {
	if source == nil || percent < 0 || percent > 200 {
		return false
	}
	source.gainOffset.Store(int32(percent - 100))
	return true
}

func sharePCM(input []byte, percent int) []byte {
	if percent == 100 {
		return input
	}
	output := make([]byte, len(input))
	if percent == 0 {
		return output
	}
	for i := 0; i+1 < len(input); i += 2 {
		value := int(int16(binary.LittleEndian.Uint16(input[i:]))) * percent / 100
		binary.LittleEndian.PutUint16(output[i:], uint16(max(-32768, min(32767, value))))
	}
	return output
}
