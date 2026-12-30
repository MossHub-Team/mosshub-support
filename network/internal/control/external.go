package control

// Valid is deliberately independent of the transport credential. A live
// connection alone does not make a public service or a friendship current.
func (b ExternalBinding) Valid() bool {
	if b.Grant == 0 || !ValidLabel(b.PeerID) || !ValidLabel(b.Alias) {
		return false
	}
	if b.Entry == "support" {
		return b.Use == Support && ValidLabel(b.RoomID) && b.Version > 0 && b.RelationshipID == "" && b.ListingID == "" && b.ServiceID == ""
	}
	if b.RoomID != "" {
		return false
	}
	return b.Entry == "network" && b.Use == Relay && b.RelationshipID == "" && ValidLabel(b.ListingID) && b.Version > 0 && ValidLabel(b.ServiceID)
}
