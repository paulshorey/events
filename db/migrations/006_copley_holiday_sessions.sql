-- Boston.gov lists its 2026 Copley holiday program twice on each of these
-- six dates. The organizer describes one afternoon program. Keep both claims
-- with their original hours and join only these reviewed editions.
WITH dates(day) AS (VALUES
  ('2026-12-05'), ('2026-12-06'), ('2026-12-12'), ('2026-12-13'), ('2026-12-19'), ('2026-12-20')
), listings(node,wall_time) AS (VALUES
  ('node-16688721','02:00:00'), ('node-16688731','14:00:00')
), sessions AS (
  SELECT day, concat_ws(':',node,day,wall_time) AS record_key FROM dates CROSS JOIN listings
)
INSERT INTO catalogue_occurrence_links
  (collection_id,publisher,listing_key,record_key,event_url,edition_year,venue_id,edition_key,review_url)
SELECT 'url-054','boston.gov',record_key,record_key,
       'https://www.eventbrite.com/e/boston-parks-recreation-presents-wreath-making-with-vow-vine-florals-tickets-2005337558620?utm_campaign=social&utm_content=attendeeshare&utm_medium=discovery&utm_term=es1-listing-c&aff=ebdsshcopyurl',
       2026,'copley-square-park','holidays-on-the-square-' || day,
       'https://www.boston.gov/news/city-boston-announces-holidays-square-copley-square-park'
FROM sessions;
