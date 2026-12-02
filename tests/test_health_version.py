from http.server import HTTPServer
from io import BytesIO
import json
import unittest
from unittest.mock import Mock, patch

import server


class HealthVersionTests(unittest.TestCase):
    def test_health_reports_app_version(self):
        port = 8767
        request = Mock()
        request.makefile.return_value = BytesIO(
            f"GET /health HTTP/1.0\r\nHost: {server.HOST}:{port}\r\n\r\n".encode()
        )
        with patch("socketserver.socket.socket"), patch.object(server.SESSIONS, "stopping", False):
            with HTTPServer((server.HOST, port), server.ChatHandler, bind_and_activate=False) as httpd:
                httpd.server_port = port
                httpd.finish_request(request, (server.HOST, 12345))

        response = b"".join(call.args[0] for call in request.sendall.call_args_list)
        headers, body = response.split(b"\r\n\r\n", 1)
        self.assertTrue(headers.startswith(b"HTTP/1.0 200 "))
        self.assertEqual(json.loads(body)["version"], server.APP_VERSION)
