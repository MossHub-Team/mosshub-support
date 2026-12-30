package control

// Lease returns the time of the next renewal for persistence adapters.
func (s *State) Lease(device string) int64 { return s.Devices[device].Until }
