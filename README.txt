
MELBOURNE WEATHER MONITOR
=========================

This website is designed for the original iPad mini
running iOS 9.3.6.

INSTALLATION
------------

1. Publish this repository using GitHub Pages.
2. Open the published website in Safari on the iPad.
3. Tap the Share button.
4. Choose Add to Home Screen.
5. Name it Melbourne Weather.
6. Tap Add.

DATA SOURCES
------------

All weather data comes from the Australian Bureau of Meteorology (BOM):

  - Observations: the BOM 72-hour station feed for Melbourne
    (Olympic Park), updated every 30 minutes.
  - Forecast: BOM's official Victorian forecast file (IDV10753.xml) for
    Melbourne: daily maximum and minimum temperature and chance of rain.

That file has no UV, pressure, humidity or wind forecast, and BOM does not
publish a pressure or humidity forecast at all. Open-Meteo fills ONLY those
missing values, and they are drawn as hollow dots. Anything BOM supplies
always takes priority.

The chart shows the last 3 days, today, and a 7 day forecast. The oldest day
is marked with * when BOM's 72 hours only cover part of it.

HOW IT WORKS
------------

The page on GitHub Pages asks the Cloudflare Worker (src/index.js) for data.
The Worker fetches BOM and Open-Meteo, merges them and returns one small
reply, so the old iPad never has to talk to those sites directly.
The address of the Worker is PROXY_BASE near the top of the page script.

An internet connection is required.
The dashboard refreshes hourly while it is open.

Weather data (c) Commonwealth of Australia, Bureau of Meteorology.
For personal, non-commercial use. Observations are automatic weather
station readings and are not quality-controlled.
