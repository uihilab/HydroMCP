// Offline: a 200 response that is really an error page is recognized, using the
// bodies the source test run actually stored as "data" (its results CSV, kept outside the repo).
import { test } from "node:test";
import assert from "node:assert/strict";
import { upstreamErrorIn } from "../src/retrievers/hydrolang.ts";

test("HTML pages are errors, reported with their title and text", () => {
  const silo = "<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. Please consult with your administrator.<br><br>Your support ID is: 123</body></html>";
  assert.match(upstreamErrorIn(silo)!, /HTML page instead of data \("Request Rejected"\): The requested URL was rejected/);

  const isric = '<HTML><HEAD><TITLE>MapServer Message</TITLE></HEAD><BODY BGCOLOR="#FFFFFF">msLoadMap(): Unable to access file. (/map/nope.map)</BODY></HTML>';
  assert.match(upstreamErrorIn(isric)!, /\("MapServer Message"\): msLoadMap\(\): Unable to access file/);

  const listing = "<!DOCTYPE HTML PUBLIC \"-//W3C//DTD HTML 3.2 Final//EN\">\n<html><head><title>Index of /data/json</title></head><body><h1>Index of /data/json</h1><a href=\"USDM.json\">USDM.json</a></body></html>";
  assert.match(upstreamErrorIn(listing)!, /\("Index of \/data\/json"\)/);
});

test("OGC exception documents are errors, reported with the exception text", () => {
  const wfs = '<?xml version="1.0" ?>\n<ServiceExceptionReport version="1.2.0" xmlns="http://www.opengis.net/ogc"><ServiceException>\n  bbox and cql_filter both specified but are mutually exclusive\n</ServiceException></ServiceExceptionReport>';
  assert.equal(upstreamErrorIn(wfs), "returned a service exception instead of data: bbox and cql_filter both specified but are mutually exclusive");

  const ows = '<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception exceptionCode="InvalidParameterValue"><ows:ExceptionText>Requested property: nonexistent_field is not available</ows:ExceptionText></ows:Exception></ows:ExceptionReport>';
  assert.match(upstreamErrorIn(ows)!, /nonexistent_field is not available/);
});

test("EPA HMS's error envelope is an error", () => {
  const hms = { dataset: "", dataSource: "", metadata: { ERROR: "Unable to complete request due to invalid request or unknown error." }, data: {} };
  assert.equal(upstreamErrorIn(hms), "returned an error instead of data: Unable to complete request due to invalid request or unknown error.");
});

test("real payloads are not mistaken for errors", () => {
  const waterml = '<?xml version="1.0" encoding="utf-8"?><ns1:timeSeriesResponse xmlns:ns1="http://www.cuahsi.org/waterML/1.1/"><ns1:timeSeries/></ns1:timeSeriesResponse>';
  const geojson = { type: "FeatureCollection", features: [{ type: "Feature", properties: { error: "none" }, geometry: null }] };
  const csv = "site_no,datetime,value\n05454500,2024-06-01,1234";
  const hmsWithData = { metadata: { ERROR: "partial" }, data: { "2024-06-01": ["1.2"] } };
  const mentionsError = { status: "ok", note: "error bars omitted", values: [1, 2, 3] };
  for (const raw of [waterml, geojson, csv, hmsWithData, mentionsError, [], "", null]) {
    assert.equal(upstreamErrorIn(raw), null, JSON.stringify(raw).slice(0, 60));
  }
});
