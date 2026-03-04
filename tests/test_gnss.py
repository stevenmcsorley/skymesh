from api.main import normalize_gnss_event, parse_gnss_heatmap_cells


def test_normalize_gnss_event_prefers_named_assets() -> None:
    event = normalize_gnss_event(
        "jamming",
        "2026-03-03",
        {
            "eventId": "7",
            "latitude": 38.02919,
            "longitude": -107.2495,
            "startTime": "2026-03-03T00:01:26.001Z",
            "endTime": "2026-03-03T00:39:46.002Z",
            "numFltAffected": 14,
            "trajectoryImage": "jamming/2026/03/03/events/7/accumulated_trajectories.jpg",
            "flightTrajectoryVideo": "jamming/2026/03/03/events/7/trajectories.mp4",
        },
    )
    assert event is not None
    assert event["kind"] == "jamming"
    assert event["affectedFlights"] == 14
    assert event["imageUrl"].endswith("accumulated_trajectories.jpg")
    assert event["videoUrl"].endswith("trajectories.mp4")


def test_parse_jamming_heatmap_cells_decodes_boundaries() -> None:
    cells = parse_gnss_heatmap_cells(
        "jamming",
        {
            "data": [
                {
                    "h3Index": "84daaa5ffffffff",
                    "lowQualityCount": 4,
                    "totalAircraftCount": 15,
                    "timestamp": "2026-03-03T12:00:00.000Z",
                }
            ]
        },
    )
    assert len(cells) == 1
    cell = cells[0]
    assert cell["kind"] == "jamming"
    assert cell["affectedFlights"] == 4
    assert cell["seenAircraft"] == 15
    assert len(cell["boundary"]) >= 6
    assert cell["boundary"][0] == cell["boundary"][-1]


def test_parse_spoofing_heatmap_cells_aggregates_events_by_h3() -> None:
    cells = parse_gnss_heatmap_cells(
        "spoofing",
        {
            "data": {
                "event_1": [
                    {"h3Index": "8464105ffffffff", "spoofedFlightCount": 1, "seenAircraftCount": 1},
                    {"h3Index": "8464105ffffffff", "spoofedFlightCount": 2, "seenAircraftCount": 3},
                ]
            }
        },
    )
    assert len(cells) == 1
    cell = cells[0]
    assert cell["affectedFlights"] == 3
    assert cell["seenAircraft"] == 4
    assert cell["severity"] > 0
