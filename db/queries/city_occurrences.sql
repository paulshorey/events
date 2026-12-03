-- A fixed DATE can replace the city-local clock for a reproducible dev export.
WITH claims AS (
 SELECT c.*,
        CASE WHEN c.collection_id='url-036' AND c.publisher='lacity.gov' AND c.projection='listing' THEN
          EXISTS (SELECT FROM source_observations o WHERE (o.run_id,o.record_key)=(c.run_id,c.listing_key)
                  AND o.payload->'warnings' ? 'source_agenda_canceled')
        ELSE false END AS agenda_canceled,
        city.name AS city, (CURRENT_TIMESTAMP AT TIME ZONE city.time_zone)::date AS from_date
 FROM catalogue_claims c JOIN catalogue_cities city ON city.id=c.city_id
 WHERE c.resolution='reviewed_venue'
)
SELECT city_id,city,venue_id,venue,street_address,reference_url AS venue_reference,occurrence_key,
       min(start_date) AS sort_date,
       (array_agg(title ORDER BY verified_at DESC,publisher,collection_id,listing_key,record_key))[1] AS title,
       CASE WHEN min(start_date)=max(start_date) THEN min(start_date) END AS start_date,
       CASE WHEN count(end_date)=count(*) AND min(end_date)=max(end_date) THEN min(end_date) END AS end_date,
       CASE WHEN count(start_local)=count(*) AND min(start_local)=max(start_local)
                  AND count(DISTINCT time_zone)<=1 AND (count(time_zone)=count(*) OR count(time_zone)=0)
                  AND count(DISTINCT time_zone_label)<=1 AND (count(time_zone_label)=count(*) OR count(time_zone_label)=0)
            THEN min(start_local) END AS start_local,
       CASE WHEN count(time_zone)=count(*) AND min(time_zone)=max(time_zone) THEN min(time_zone) END AS time_zone,
       CASE WHEN count(time_zone_label)=count(*) AND min(time_zone_label)=max(time_zone_label) THEN min(time_zone_label) END AS time_zone_label,
       CASE WHEN bool_and(cancellation_claim) THEN 'cancellation_reported'
            WHEN bool_or(cancellation_claim OR agenda_canceled) THEN 'check_publisher_status' ELSE 'listed' END AS status,
       min(verified_at) AS oldest_claim_at,max(verified_at) AS last_verified_at,
       jsonb_agg(jsonb_build_object('publisher',publisher,'url',event_url,'title',title,'collection',collection_id,
         'run',run_id,'record',record_key,'listing_key',listing_key,'projection',projection,
         'start_date',start_date,'end_date',end_date,'start_local',start_local,'end_local',end_local,
         'zone',time_zone,'zone_label',time_zone_label,'precision',precision,'cancellation_claim',cancellation_claim,'agenda_canceled',agenda_canceled,'verified_at',verified_at,
         'source_location',source_location,'attendance',attendance,'role',role,'place_label',place_label,'listing_page',listing_page,'listing_hash',listing_hash,
         'capture_page',capture_page,'capture_hash',capture_hash,'edition_reference',edition_reference)
         ORDER BY publisher,collection_id,listing_key,record_key) AS claims
FROM claims GROUP BY city_id,city,venue_id,venue,street_address,reference_url,occurrence_key
HAVING bool_or(start_date<from_date+90 AND coalesce(end_date,start_date)>=from_date)
ORDER BY city, min(start_date),title,occurrence_key;
