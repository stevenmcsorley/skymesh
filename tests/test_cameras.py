from api.main import extract_iframe_src, make_mock_camera_sites, parse_camera_csv_rows, parse_camera_feed


def test_make_mock_camera_sites_emits_records() -> None:
    cameras = make_mock_camera_sites(now_sec=1_700_000_000)
    assert len(cameras) >= 8
    first = cameras[0]
    assert first["id"]
    assert -90 <= float(first["lat"]) <= 90
    assert -180 <= float(first["lon"]) <= 180
    assert first["kind"] in {"traffic", "webcam"}


def test_parse_camera_feed_parses_feature_and_item_shapes() -> None:
    payload = {
        "source": "external",
        "items": [
            {
                "id": "cam-001",
                "title": "Bridge Cam",
                "lat": 37.8,
                "lon": -122.4,
                "kind": "traffic",
                "status": "online",
                "streamUrl": "https://example.test/cam-001",
                "timestamp": 1_700_000_001,
            }
        ],
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "id": "cam-002",
                    "name": "Square Cam",
                    "type": "webcam",
                    "updated_at": "2024-01-01T00:00:00Z",
                },
                "geometry": {"type": "Point", "coordinates": [2.2945, 48.8584]},
            }
        ],
    }

    cameras = parse_camera_feed(payload, now_sec=1_700_000_010)
    by_id = {camera["id"]: camera for camera in cameras}
    assert "cam-001" in by_id
    assert "cam-002" in by_id
    assert by_id["cam-001"]["kind"] == "traffic"
    assert by_id["cam-002"]["kind"] == "webcam"
    assert by_id["cam-001"]["streamUrl"] == "https://example.test/cam-001"


def test_parse_camera_csv_rows_parses_uk_traffic_format() -> None:
    rows = [
        {
            "Camera": "Site 1",
            "Camera Name": "Framwellgate Peth",
            "Status": "Live",
            "Link": "https://example.test/site-1",
            "Camera Type": "Traffic",
            "Camera Area": "Durham",
            "LAT": "54.784342",
            "LONG": "-1.584852",
            "EASTING": "426696",
            "NORTHING": "543361",
        }
    ]

    cameras = parse_camera_csv_rows(rows, now_sec=1_700_000_100)
    assert len(cameras) == 1
    camera = cameras[0]
    assert camera["id"] == "Site 1"
    assert camera["title"] == "Framwellgate Peth"
    assert camera["kind"] == "traffic"
    assert camera["status"] == "ok"
    assert camera["streamUrl"] == "https://example.test/site-1"
    assert camera["source"] == "uk-durham"


def test_extract_iframe_src_from_camera_landing_page() -> None:
    html = """
    <div class="traffic-cam-container">
      <iframe src="https://dcc.ussgroup.co.uk/i_dutmc_26.html" title="Webcam feed"></iframe>
    </div>
    """
    src = extract_iframe_src(html, "https://www.durham.gov.uk/article/6258")
    assert src == "https://dcc.ussgroup.co.uk/i_dutmc_26.html"


def test_extract_iframe_src_ignores_tracking_iframe() -> None:
    html = """
    <noscript>
      <iframe src="https://www.googletagmanager.com/ns.html?id=GTM-TLTZTR"></iframe>
    </noscript>
    <div class="traffic-cam-container">
      <iframe src="https://dcc.ussgroup.co.uk/i_dutmc_31.html" title="Webcam feed"></iframe>
    </div>
    """
    src = extract_iframe_src(html, "https://www.durham.gov.uk/article/23825")
    assert src == "https://dcc.ussgroup.co.uk/i_dutmc_31.html"
