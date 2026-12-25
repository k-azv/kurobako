package platform

import (
	"bytes"
	"encoding/binary"
	"io"
)

const maxJPEGEXIFScanBytes = 1 << 20

var jpegEXIFHeader = []byte("Exif\x00\x00")

// ReadJPEGEXIFOrientation scans JPEG APP1 segments within a 1 MiB cap and returns
// the TIFF Orientation tag (1..8) when present.
func ReadJPEGEXIFOrientation(r io.Reader) (int, bool) {
	limited := io.LimitReader(r, maxJPEGEXIFScanBytes)
	var soi [2]byte
	if _, err := io.ReadFull(limited, soi[:]); err != nil || soi[0] != 0xFF || soi[1] != 0xD8 {
		return 0, false
	}
	var one [1]byte
	var lenBuf [2]byte
	for {
		if _, err := io.ReadFull(limited, one[:]); err != nil || one[0] != 0xFF {
			return 0, false
		}
		for one[0] == 0xFF {
			if _, err := io.ReadFull(limited, one[:]); err != nil {
				return 0, false
			}
		}
		marker := one[0]
		if marker == 0x00 || marker == 0xD9 || marker == 0xDA {
			return 0, false
		}
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD8) {
			continue
		}
		if _, err := io.ReadFull(limited, lenBuf[:]); err != nil {
			return 0, false
		}
		segLen := int(binary.BigEndian.Uint16(lenBuf[:]))
		if segLen < 2 {
			return 0, false
		}
		payloadLen := segLen - 2
		if marker != 0xE1 {
			if _, err := io.CopyN(io.Discard, limited, int64(payloadLen)); err != nil {
				return 0, false
			}
			continue
		}
		payload := make([]byte, payloadLen)
		if _, err := io.ReadFull(limited, payload); err != nil {
			return 0, false
		}
		if orientation, ok := parseEXIFOrientation(payload); ok {
			return orientation, true
		}
	}
}

func parseEXIFOrientation(payload []byte) (int, bool) {
	if !bytes.HasPrefix(payload, jpegEXIFHeader) {
		return 0, false
	}
	tiff := payload[len(jpegEXIFHeader):]
	if len(tiff) < 8 {
		return 0, false
	}
	var order binary.ByteOrder
	switch {
	case tiff[0] == 'I' && tiff[1] == 'I':
		order = binary.LittleEndian
	case tiff[0] == 'M' && tiff[1] == 'M':
		order = binary.BigEndian
	default:
		return 0, false
	}
	if order.Uint16(tiff[2:4]) != 0x002A {
		return 0, false
	}
	ifdOffset := uint64(order.Uint32(tiff[4:8]))
	if ifdOffset < 8 || ifdOffset+2 > uint64(len(tiff)) {
		return 0, false
	}
	count := int(order.Uint16(tiff[ifdOffset : ifdOffset+2]))
	for i := range count {
		entryOffset := ifdOffset + 2 + uint64(i)*12
		if entryOffset+12 > uint64(len(tiff)) {
			return 0, false
		}
		if order.Uint16(tiff[entryOffset:entryOffset+2]) != 0x0112 {
			continue
		}
		// TIFF SHORT(3) 且 count=1 时，2 字节方向值在大端与小端下均左对齐存放于 4 字节值域前两字节
		if order.Uint16(tiff[entryOffset+2:entryOffset+4]) != 3 ||
			order.Uint32(tiff[entryOffset+4:entryOffset+8]) != 1 {
			return 0, false
		}
		orientation := int(order.Uint16(tiff[entryOffset+8 : entryOffset+10]))
		if orientation < 1 || orientation > 8 {
			return 0, false
		}
		return orientation, true
	}
	return 0, false
}
