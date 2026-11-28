
import api from '@atproto/api';
import { getStore } from '@netlify/blobs';
import * as dotenv from 'dotenv';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import localizedFormat from 'dayjs/plugin/localizedFormat.js';
import process from 'process';
import { calculateFeltRadius } from '../../socalEarthquakeRadius.mjs';
import { calculateZoom } from '../../radiusToZoom.mjs';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(localizedFormat);

const tz: string = "America/Los_Angeles";

const { BskyAgent, RichText } = api;

const agent = new BskyAgent({
    service: 'https://bsky.social',
});

interface Earthquake {
    id: string;
    properties: {
        mag: number;
        place: string;
        time: number;
        updated: number;
        url: string;
        sig: number;
        code: string;
        type: string;
        title: string;
    };
    geometry: {
        coordinates: [number, number, number];
    };
}

function getMagnitudeCategory(magnitude: number): string {
    if (magnitude >= 8) return 'great';
    if (magnitude >= 7) return 'major';
    if (magnitude >= 6) return 'strong';
    if (magnitude >= 5) return 'moderate';
    if (magnitude >= 4) return 'light';
    if (magnitude >= 2.5) return 'minor';
    return 'micro';
}

async function post(
    bleat: string,
    id: number,
    link: string,
    title: string,
    description: string,
    blobUri?: string,
    altText?: string
) {
    const richText = new RichText({
        text: bleat,
    });

    await richText.detectFacets(agent);

    const embed: any = {
        $type: 'app.bsky.embed.external',
        external: {
            uri: link,
            title: `${title} | ${id}`,
            description,
        },
    };

    if (blobUri) {
        embed.external.thumb = blobUri;

        if (altText) {
            embed.external.alt = altText;
        }

        console.log(`Attaching image blob: ${blobUri}`);
    }

    await agent.post({
        text: richText.text,
        langs: ['en-US'],
        facets: richText.facets,
        embed,
    });

    console.log(`Successfully posted quake ${id}!`);
}

export default async () => {
    dotenv.config();

    console.log('Starting scheduled earthquake check...');

    const handle =
        process.env.BLUESKY_HANDLE || 'earthquakesla.bsky.social';

    // Persistent storage shared across scheduled executions.
    const quakeStore = getStore('posted-earthquakes');

    try {
        // Authenticate with Bluesky.
        console.log('Authenticating with Bluesky...');

        await agent.login({
            identifier: process.env.BLUESKY_USERNAME!,
            password: process.env.BLUESKY_PASSWORD!,
        });

        // Import existing posts on the first execution.
        // This prevents historical earthquakes from being reposted.
        const migrationKey = 'migration-bluesky-feed-v1';
        const migrationComplete = await quakeStore.get(migrationKey);

        if (!migrationComplete) {
            console.log('Initial Bluesky feed synchronization...');

            let cursor: string | undefined;
            let importedCount = 0;

            do {
                const postsRes = await agent.getAuthorFeed({
                    actor: handle,
                    limit: 100,
                    cursor,
                });

                for (const item of postsRes.data.feed) {
                    const embed = item.post?.embed;

                    if (
                        embed?.$type ===
                        'app.bsky.embed.external#view'
                    ) {
                        const externalEmbed =
                            embed as api.AppBskyEmbedExternal.View;

                        const url = externalEmbed.external?.uri;

                        if (url) {
                            const id = url.split('/').pop();

                            if (id) {
                                await quakeStore.set(
                                    id,
                                    JSON.stringify({
                                        status: 'posted',
                                        imported: true,
                                        importedAt: new Date().toISOString(),
                                    })
                                );

                                importedCount++;
                            }
                        }
                    }
                }

                cursor = postsRes.data.cursor;

            } while (cursor);

            await quakeStore.set(
                migrationKey,
                new Date().toISOString()
            );

            console.log(
                `Imported ${importedCount} existing earthquake posts.`
            );
        }

    } catch (error) {
        console.error('Initialization Error:', error);

        return new Response(
            'Internal Error during initialization',
            { status: 500 }
        );
    }

    // Fetch earthquakes from the previous three hours.
    const lookbackHours = 3;

    const startTime = dayjs()
        .subtract(lookbackHours, 'hour')
        .toISOString();

    const apiUrl =
        `https://earthquake.usgs.gov/fdsnws/event/1/query` +
        `?format=geojson` +
        `&minmagnitude=1` +
        `&latitude=34.14818` +
        `&longitude=-118.27332` +
        `&maxradiuskm=100` +
        `&starttime=${startTime}`;

    try {
        const response = await fetch(apiUrl);

        if (!response.ok) {
            throw new Error(`USGS API error: ${response.status}`);
        }

        const data = await response.json();

        // Always process oldest earthquakes first.
        const earthquakes: Earthquake[] = data.features;

        earthquakes.sort(
            (a, b) =>
                a.properties.time - b.properties.time
        );

        console.log(
            `USGS returned ${earthquakes.length} events, sorted oldest first.`
        );

        for (const earthquake of earthquakes) {
            const code = earthquake.id;
            const magnitude = earthquake.properties.mag;
            const type = earthquake.properties.type;

            if (
                magnitude === null ||
                magnitude === undefined
            ) {
                console.warn(`Skipping ${code}: Missing magnitude.`);
                continue;
            }

            // Skip non-earthquake events below magnitude 2.5.
            if (type !== 'earthquake' && magnitude < 2.5) {
                console.log(
                    `Skipping ${code}: Type ${type}, magnitude ${magnitude}.`
                );
                continue;
            }

            // Check persistent storage.
            const existing = await quakeStore.get(code);

            if (existing) {
                console.log(
                    `Skipping ${code}: Already claimed or posted.`
                );
                continue;
            }

            // GeoJSON coordinate order is longitude, latitude, depth.
            const longitude = earthquake.geometry.coordinates[0];
            const latitude = earthquake.geometry.coordinates[1];
            const depth = earthquake.geometry.coordinates[2];

            const time = dayjs(earthquake.properties.time).utc();
            const location = earthquake.properties.place;
            const link = earthquake.properties.url;
            const title = earthquake.properties.title;

            const TARGET_MMI = 2.5;

            const category = getMagnitudeCategory(magnitude);

            const subBleat =
                magnitude >= 2.5
                    ? ' and to report shaking'
                    : '';

            const id = parseInt(earthquake.properties.code, 10);

            if (isNaN(id)) {
                console.warn(`Skipping ${code}: Invalid earthquake ID.`);
                continue;
            }

            const seismicData = calculateFeltRadius(
                magnitude,
                depth,
                TARGET_MMI
            );

            const radius = seismicData.radius;
            const zoom = calculateZoom(radius);

            let blobUri: string | undefined;

            // Generate and upload map image.
            try {
                const apiKey = process.env.GEOAPIFY_API_KEY;

                if (!apiKey) {
                    throw new Error('Missing GEOAPIFY_API_KEY');
                }

                const mapUrl =
                    `https://maps.geoapify.com/v1/staticmap` +
                    `?style=osm-bright-smooth` +
                    `&center=lonlat%3A${longitude}%2C${latitude}` +
                    `&zoom=${zoom}` +
                    `&bearing=0&pitch=0` +
                    `&width=644&height=322` +
                    `&scaleFactor=1` +
                    `&marker=lonlat%3A${longitude}%2C${latitude}%3Bcolor%3A%23ff0000` +
                    `&apiKey=${apiKey}`;

                const controller = new AbortController();

                const timeoutId = setTimeout(
                    () => controller.abort(),
                    5000
                );

                try {
                    const imageResponse = await fetch(mapUrl, {
                        headers: {
                            'User-Agent': 'Mozilla/5.0',
                        },
                        signal: controller.signal,
                    });

                    if (imageResponse.ok) {
                        const arrayBuffer =
                            await imageResponse.arrayBuffer();

                        const imageBuffer = Buffer.from(arrayBuffer);

                        const uploadResponse =
                            await agent.uploadBlob(
                                imageBuffer as unknown as Uint8Array,
                                {
                                    encoding: 'image/jpeg',
                                } as any
                            ) as any;

                        blobUri = uploadResponse.data.blob;

                        console.log(`Map uploaded for ${code}.`);
                    } else {
                        console.warn(
                            `Map API returned ${imageResponse.status} for ${code}.`
                        );
                    }
                } finally {
                    clearTimeout(timeoutId);
                }

            } catch (imgError) {
                console.error(
                    `Image generation failed for ${code}:`,
                    imgError
                );

                console.warn('Continuing without image.');
            }

            const altText =
                `Map showing the epicenter of a magnitude ` +
                `${magnitude.toFixed(1)} earthquake at ` +
                `${latitude.toFixed(3)}N, ${longitude.toFixed(3)}W. ` +
                `The map is zoomed to show the estimated felt area.`;

            const bleatText =
                `#Earthquake Update: A magnitude ` +
                `${magnitude.toFixed(2)} ${type} took place ` +
                `${location} at ${time.tz(tz).format('LTS')}. ` +
                `#${category}\n` +
                `For details from the USGS${subBleat}:`;

            const description =
                `${time.format('YYYY-MM-DD HH:mm:ss [(UTC)]')} | ` +
                `${latitude.toFixed(3)}°N ` +
                `${longitude.toFixed(3)}°W | ` +
                `${depth.toFixed(1)} km depth`;

            // Atomically claim the earthquake.
            // Only one execution can successfully create this key.
            console.log(`Claiming earthquake ${code}...`);

            const claim = await quakeStore.set(
                code,
                JSON.stringify({
                    status: 'posting',
                    claimedAt: new Date().toISOString(),
                }),
                {
                    onlyIfNew: true,
                }
            );

            if (!claim.modified) {
                console.log(
                    `Skipping ${code}: Another execution claimed it.`
                );
                continue;
            }

            try {
                console.log(`Posting earthquake ${code}...`);

                await post(
                    bleatText,
                    id,
                    link,
                    title,
                    description,
                    blobUri,
                    altText
                );

                // Save successful post.
                await quakeStore.set(
                    code,
                    JSON.stringify({
                        status: 'posted',
                        postedAt: new Date().toISOString(),
                        magnitude,
                        place: location,
                    })
                );

                console.log(
                    `Successfully saved earthquake ${code}.`
                );

            } catch (postError) {
                console.error(
                    `Posting failed for ${code}:`,
                    postError
                );

                // Keep the claim to avoid accidental duplicates.
                throw postError;
            }
        }

    } catch (error) {
        console.error('Error during USGS processing:', error);

        return new Response(
            'Error processing earthquakes',
            { status: 500 }
        );
    }

    console.log(
        `Check completed successfully at ${dayjs().format()}`
    );

    return new Response('Check completed', { status: 200 });
};