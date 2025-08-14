// main.js
const { app, BrowserWindow, ipcMain } = require('electron');
const express = require('express');
const puppeteer = require('puppeteer');
const path = require('path');
const WebSocket = require('ws');
const fs = require('fs').promises;

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
    console.error('[Main] Unhandled Rejection at:', promise, 'reason:', reason);
});

const expressApp = express();
expressApp.use(express.json());

let abortController = null;

/**
 * Scrape tracking information from Maersk
 * @param {string} trackingId - Tracking ID
 * @param {Object} browser - Puppeteer browser instance
 * @returns {Object} Shipment information
 */
async function trackMaerskShipment(trackingId, browser) {
    console.log(`[Maersk] Starting scrape for ${trackingId}`);
    const url = `https://www.maersk.com/tracking/${trackingId}`;
    let page;

    try {
        page = await browser.newPage();
        console.log(`[Maersk] Created new page for ${trackingId}`);
        await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
        await page.setViewport({ width: 1280, height: 800 });

        // Log failed requests safely
        page.on('requestfailed', request => {
            const failure = request.failure();
            console.error(`[Maersk] Request failed for ${trackingId}: ${request.url()} - ${failure?.errorText || 'No failure info'}`);
        });

        // Retry page load
        let retryCount = 0;
        const maxRetries = 3;
        let loaded = false;
        while (retryCount < maxRetries && !loaded) {
            try {
                console.log(`[Maersk] Loading page ${url} (attempt ${retryCount + 1})`);
                await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
                loaded = true;
                console.log(`[Maersk] Page loaded successfully for ${trackingId}`);
            } catch (e) {
                retryCount++;
                console.error(`[Maersk] Page load error for ${trackingId} (attempt ${retryCount}): ${e.message}`);
                if (retryCount < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
                } else {
                    throw new Error(`Failed to load page after ${maxRetries} attempts`);
                }
            }
        }

        // Handle cookie popup
        const cookieButtonSelector = '[data-test="coi-allow-all-button"]';
        try {
            const button = await page.waitForSelector(cookieButtonSelector, { timeout: 5000 });
            if (button) {
                console.log(`[Maersk] Clicking cookie button for ${trackingId}`);
                await button.click();
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        } catch (e) {
            console.warn(`[Maersk] Error handling cookie popup for ${trackingId}: ${e.message}`);
        }

        // Check for no result
        await page.waitForSelector('.track-grid__content', { timeout: 30000 }).catch(() => {
            console.warn(`[Maersk] track-grid__content not found for ${trackingId}`);
        });

        const noResult = await page.evaluate(() => document.body.innerText.includes('No result found'));
        if (noResult) {
            console.error(`[Maersk] No result found for ${trackingId}`);
            throw new Error('No result found');
        }

        // Extract data
        console.log(`[Maersk] Extracting data for ${trackingId}`);
        const shipmentInfo = await page.evaluate(() => {
            const shipmentInfo = {
                trackingId: '',
                summary: {},
                container: {},
                milestones: []
            };

            const summaryList = document.querySelector('.search-summary-ocean__list');
            if (summaryList) {
                shipmentInfo.summary['Bill of Lading number'] = document.querySelector('[data-test="transport-doc-value"]')?.textContent.trim() || 'N/A';
                shipmentInfo.summary['From'] = document.querySelector('[data-test="track-from-value"]')?.textContent.trim() || 'N/A';
                shipmentInfo.summary['To'] = document.querySelector('[data-test="track-to-value"]')?.textContent.trim() || 'N/A';
            }

            const containerHeader = document.querySelector('[data-test^="container-header-"]');
            const containerInfo = document.querySelector('[data-test="container-info"]');
            if (containerHeader) {
                shipmentInfo.container['Container Number'] = containerHeader.querySelector('[data-test="container-details"] .mds-text--medium-bold')?.textContent.trim() || 'N/A';
                shipmentInfo.container['Container Type'] = containerHeader.querySelectorAll('[data-test="container-details"] span')[2]?.textContent.trim() || 'N/A';
                shipmentInfo.container['Last Updated'] = containerHeader.querySelector('[data-test="last-updated"] span')?.textContent.trim() || 'N/A';
                shipmentInfo.container['Current Location'] = containerInfo?.querySelector('[data-test="container-location"] [slot="sublabel"]')?.textContent.trim() || 'N/A';
            }

            const milestones = document.querySelectorAll('.transport-plan__list [data-test*="transport-plan-item"]');
            milestones.forEach(element => {
                const milestone = {
                    location: element.querySelector('[data-test="location-name"]')?.textContent.trim() || '',
                    event: element.querySelector('[data-test="milestone"] > span')?.textContent.trim() || 'N/A',
                    date: element.querySelector('[data-test="milestone-date"]')?.textContent.trim() || 'N/A',
                    details: Array.from(element.querySelector('[data-test="milestone"]').childNodes)
                        .filter(node => node.nodeType === 3)
                        .map(node => node.textContent.trim())
                        .filter(text => text && text !== '()')
                        .join(' ') || ''
                };
                shipmentInfo.milestones.push(milestone);
            });

            return shipmentInfo;
        });

        shipmentInfo.trackingId = trackingId;
        console.log(`[Maersk] Completed scrape for ${trackingId}`);
        return shipmentInfo;
    } catch (error) {
        console.error(`[Maersk] Error processing ${trackingId}: ${error.message}`);
        throw error;
    } finally {
        if (page) {
            console.log(`[Maersk] Closing page for ${trackingId}`);
            await page.close().catch(e => console.error(`[Maersk] Error closing page for ${trackingId}: ${e.message}`));
        }
    }
}

/**
 * Scrape tracking information from ONE
 * @param {string} trackingId - Tracking ID
 * @param {Object} browser - Puppeteer browser instance
 * @returns {Object} Shipment information
 */
async function trackONEShipment(trackingId, browser) {
    console.log(`[ONE] Starting scrape for ${trackingId}`);
    const url = `https://ecomm.one-line.com/one-ecom/manage-shipment/cargo-tracking`;
    let page;

    try {
        page = await browser.newPage();
        console.log(`[ONE] Created new page for ${trackingId}`);
        await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
        await page.setViewport({ width: 1280, height: 800 });

        // Log failed requests safely
        page.on('requestfailed', request => {
            const failure = request.failure();
            console.error(`[ONE] Request failed for ${trackingId}: ${request.url()} - ${failure?.errorText || 'No failure info'}`);
        });

        // Retry page load
        let retryCount = 0;
        const maxRetries = 3;
        let loaded = false;
        while (retryCount < maxRetries && !loaded) {
            try {
                console.log(`[ONE] Loading page ${url} (attempt ${retryCount + 1})`);
                await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
                loaded = true;
                console.log(`[ONE] Page loaded successfully for ${trackingId}`);
            } catch (e) {
                retryCount++;
                console.error(`[ONE] Page load error for ${trackingId} (attempt ${retryCount}): ${e.message}`);
                if (retryCount < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
                } else {
                    throw new Error(`Failed to load page after ${maxRetries} attempts`);
                }
            }
        }

        // Add extra delay for any dynamic content
        await new Promise(resolve => setTimeout(resolve, 5000));

        // Handle cookie popup using CSS
        try {
            const acceptButtonSelector = 'button[class*="accept"], button[class*="agree"], button[id*="accept"], button[aria-label*="accept"]';
            const acceptButton = await page.waitForSelector(acceptButtonSelector, { timeout: 5000 });
            if (acceptButton) {
                await acceptButton.click();
                console.log(`[ONE] Accepted cookies for ${trackingId}`);
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        } catch (e) {
            console.warn(`[ONE] No cookie accept button or error accepting for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_cookie_${trackingId}_${Date.now()}.png` });
        }

        // Handle chat popup using CSS
        try {
            const closeButtonSelector = '.ui-dialog-titlebar-close, [aria-label="Close"], .ui-icon-circle-close';
            const closeButton = await page.waitForSelector(closeButtonSelector, { timeout: 5000 });
            if (closeButton) {
                await closeButton.click();
                console.log(`[ONE] Closed chat popup for ${trackingId}`);
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        } catch (e) {
            console.warn(`[ONE] No chat close button or error closing for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_chat_${trackingId}_${Date.now()}.png` });
        }

        // Save page content for debugging
        await fs.writeFile(`page_content_${trackingId}_${Date.now()}.html`, await page.content());

        // Wait for form to be visible and interactive
        const inputSelector = 'input[type="text"][name="ctrack-field"]';  // Trying input with name, assuming based on URL param pattern
        const searchTypeSelector = '#searchType';  // Keeping original
        const searchButtonSelector = '#btnSearch';  // Keeping original

        try {
            await page.waitForSelector(inputSelector, { visible: true, timeout: 60000 });
            console.log(`[ONE] Input field ${inputSelector} is visible for ${trackingId}`);
        } catch (e) {
            console.error(`[ONE] Input field ${inputSelector} not found for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_form_${trackingId}_${Date.now()}.png` });
            await fs.writeFile(`error_form_${trackingId}_${Date.now()}.html`, await page.content());
            throw new Error(`Input field ${inputSelector} not found: ${e.message}`);
        }

        // Set search type to Booking No. and input tracking ID
        try {
            // Retry input and search
            let inputSuccess = false;
            retryCount = 0;
            while (retryCount < maxRetries && !inputSuccess) {
                try {
                    await page.waitForSelector(searchTypeSelector, { visible: true, timeout: 30000 });
                    await page.select(searchTypeSelector, 'B');  // 'B' for Booking, confirm if correct
                    console.log(`[ONE] Set search type to Booking No. for ${trackingId}`);

                    // Remove 'ONEY' prefix if present
                    const cleanTrackingId = trackingId.startsWith('ONEY') ? trackingId.slice(4) : trackingId;
                    // Simulate human mouse movement and click on input
                    await page.mouse.move(Math.random() * 200 + 300, Math.random() * 100 + 200);
                    await page.click(inputSelector);
                    await page.focus(inputSelector);
                    // Clear the input by selecting all and deleting
                    await page.keyboard.down('Control');
                    await page.keyboard.press('A');
                    await page.keyboard.up('Control');
                    await page.keyboard.press('Backspace');
                    // Type the value with random delays
                    for (const char of cleanTrackingId) {
                        await page.keyboard.press(char);
                        await new Promise(resolve => setTimeout(resolve, Math.random() * 50 + 50));
                    }
                    console.log(`[ONE] Typed tracking ID ${cleanTrackingId} in input for ${trackingId}`);
                    // Trigger events
                    await page.evaluate((selector) => {
                        const input = document.querySelector(selector);
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        input.dispatchEvent(new Event('change', { bubbles: true }));
                        input.dispatchEvent(new Event('blur', { bubbles: true }));
                    }, inputSelector);

                    // Verify input
                    const inputValue = await page.evaluate(selector => document.querySelector(selector).value, inputSelector);
                    if (inputValue !== cleanTrackingId) {
                        throw new Error(`Input value mismatch: expected ${cleanTrackingId}, got ${inputValue}`);
                    }
                    console.log(`[ONE] Verified tracking ID ${cleanTrackingId} in input`);

                    await page.waitForSelector(searchButtonSelector, { visible: true, timeout: 30000 });
                    await page.click(searchButtonSelector);
                    console.log(`[ONE] Clicked Search button for ${trackingId}`);

                    inputSuccess = true;
                } catch (e) {
                    retryCount++;
                    console.error(`[ONE] Input or search error for ${trackingId} (attempt ${retryCount}): ${e.message}`);
                    await page.screenshot({ path: `error_input_${trackingId}_${Date.now()}.png` });
                    await fs.writeFile(`error_input_${trackingId}_${Date.now()}.html`, await page.content());
                    if (retryCount < maxRetries) {
                        await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
                    } else {
                        throw new Error(`Failed to input tracking ID or click Search after ${maxRetries} attempts: ${e.message}`);
                    }
                }
            }

            // Wait for results to load
            await page.waitForSelector('#gview_main-grid', { timeout: 30000 }).catch(async () => {
                console.warn(`[ONE] Results table not found for ${trackingId}`);
                await page.screenshot({ path: `error_table_${trackingId}_${Date.now()}.png` });
                await fs.writeFile(`error_table_${trackingId}_${Date.now()}.html`, await page.content());
            });
            await new Promise(resolve => setTimeout(resolve, 5000)); // Increased delay for data to render
        } catch (e) {
            console.error(`[ONE] Error entering tracking ID or clicking Search for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_search_${trackingId}_${Date.now()}.png` });
            await fs.writeFile(`error_search_${trackingId}_${Date.now()}.html`, await page.content());
            throw new Error(`Failed to input tracking ID or click Search: ${e.message}`);
        }

        // Check for no result
        const noResult = await page.evaluate(() => document.body.innerText.includes('No data found') || document.body.innerText.includes('There is no data.'));
        if (noResult) {
            console.error(`[ONE] No result found for ${trackingId}`);
            await page.screenshot({ path: `error_noresult_${trackingId}_${Date.now()}.png` });
            throw new Error('No result found');
        }

        // Extract data
        console.log(`[ONE] Extracting data for ${trackingId}`);
        const shipmentInfo = await page.evaluate(() => {
            const shipmentInfo = {
                trackingId: '',
                summary: {},
                container: {},
                milestones: []
            };

            const rows = document.querySelectorAll('#main-grid tbody tr.jqgfirstrow ~ tr');
            if (rows.length === 0) {
                return shipmentInfo;
            }

            // Use the first row for summary and container info
            const firstRow = rows[0];
            const cells = firstRow.querySelectorAll('td');
            shipmentInfo.summary['Booking Number'] = cells[2]?.getAttribute('title') || 'N/A';
            shipmentInfo.summary['Bill of Lading Number'] = cells[12]?.getAttribute('title') || 'N/A';

            // Collect container and milestone info from all rows
            const containers = [];
            const milestones = [];
            rows.forEach(row => {
                const cells = row.querySelectorAll('td');
                const container = {
                    'Container Number': cells[3]?.getAttribute('title') || 'N/A',
                    'Container Type': cells[6]?.getAttribute('title') || 'N/A',
                    'Seal Number': cells[5]?.getAttribute('title') || 'N/A',
                    'Weight': cells[10]?.getAttribute('title') || 'N/A',
                    'Current Location': cells[9]?.getAttribute('title') || 'N/A',
                    'Last Updated': cells[7]?.getAttribute('title') || 'N/A'
                };
                containers.push(container);

                const milestone = {
                    location: cells[9]?.getAttribute('title') || 'N/A',
                    event: cells[8]?.getAttribute('title') || 'N/A',
                    date: cells[7]?.getAttribute('title') || 'N/A',
                    details: `Container: ${cells[3]?.getAttribute('title') || 'N/A'}, Weight: ${cells[10]?.getAttribute('title') || 'N/A'}`
                };
                milestones.push(milestone);
            });

            // For single container, use the first one; for multiple, store as array
            shipmentInfo.container = containers.length === 1 ? containers[0] : { Containers: containers };
            shipmentInfo.milestones = milestones;

            return shipmentInfo;
        });

        shipmentInfo.trackingId = trackingId;
        console.log(`[ONE] Completed scrape for ${trackingId}`);
        return shipmentInfo;
    } catch (error) {
        console.error(`[ONE] Error processing ${trackingId}: ${error.message}`);
        await page.screenshot({ path: `error_final_${trackingId}_${Date.now()}.png` });
        await fs.writeFile(`error_final_${trackingId}_${Date.now()}.html`, await page.content());
        throw error;
    } finally {
        if (page) {
            console.log(`[ONE] Closing page for ${trackingId}`);
            await page.close().catch(e => console.error(`[ONE] Error closing page for ${trackingId}: ${e.message}`));
        }
    }
}
/**
 * Scrape tracking information from ShipmentLink
 * @param {string} trackingId - Tracking ID (BL No. or similar, max 12 chars)
 * @param {Object} browser - Puppeteer browser instance
 * @returns {Object} Shipment information
 */
async function trackShipmentLink(trackingId, browser) {
    console.log(`[ShipmentLink] Starting scrape for ${trackingId}`);
    const url = `https://ct.shipmentlink.com/servlet/TDB1_CargoTracking.do`;
    let page;

    try {
        page = await browser.newPage();
        console.log(`[ShipmentLink] Created new page for ${trackingId}`);
        await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
        await page.setViewport({ width: 1280, height: 800 });

        // Log failed requests safely
        page.on('requestfailed', request => {
            const failure = request.failure();
            console.error(`[ShipmentLink] Request failed for ${trackingId}: ${request.url()} - ${failure?.errorText || 'No failure info'}`);
        });

        // Retry page load
        let retryCount = 0;
        const maxRetries = 3;
        let loaded = false;
        while (retryCount < maxRetries && !loaded) {
            try {
                console.log(`[ShipmentLink] Loading page ${url} (attempt ${retryCount + 1})`);
                await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
                loaded = true;
                console.log(`[ShipmentLink] Page loaded successfully for ${trackingId}`);
            } catch (e) {
                retryCount++;
                console.error(`[ShipmentLink] Page load error for ${trackingId} (attempt ${retryCount}): ${e.message}`);
                if (retryCount < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
                } else {
                    throw new Error(`Failed to load page after ${maxRetries} attempts`);
                }
            }
        }

        // Handle cookie popup
        const cookieButtonSelector = '#btn_cookie_accept_all';
        try {
            await page.waitForSelector(cookieButtonSelector, { timeout: 10000 });
            await page.click(cookieButtonSelector);
            console.log(`[ShipmentLink] Accepted cookies for ${trackingId}`);
            await new Promise(resolve => setTimeout(resolve, 2000));
        } catch (e) {
            console.warn(`[ShipmentLink] No cookie accept button or error accepting for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_cookie_${trackingId}_${Date.now()}.png` });
        }

        // Wait for form to be visible and interactive
        const inputSelector = '#NO';
        try {
            await page.waitForSelector(inputSelector, { visible: true, timeout: 60000 });
            console.log(`[ShipmentLink] Input field #NO is visible for ${trackingId}`);
        } catch (e) {
            console.error(`[ShipmentLink] Input field #NO not found for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_form_${trackingId}_${Date.now()}.png` });
            await fs.writeFile(`error_form_${trackingId}_${Date.now()}.html`, await page.content());
            throw new Error(`Input field #NO not found: ${e.message}`);
        }

        // Input tracking ID and submit
        try {
            // Retry input and search
            let inputSuccess = false;
            retryCount = 0;
            while (retryCount < maxRetries && !inputSuccess) {
                try {
                    const cleanTrackingId = trackingId.toUpperCase().slice(0, 12);
                    // Simulate human mouse movement and click on input
                    await page.mouse.move(Math.random() * 200 + 300, Math.random() * 100 + 200);
                    await page.click(inputSelector);
                    await page.focus(inputSelector);
                    // Clear the input
                    await page.keyboard.down('Control');
                    await page.keyboard.press('A');
                    await page.keyboard.up('Control');
                    await page.keyboard.press('Backspace');
                    // Type the value with random delays
                    for (const char of cleanTrackingId) {
                        await page.keyboard.press(char);
                        await new Promise(resolve => setTimeout(resolve, Math.random() * 50 + 50));
                    }
                    console.log(`[ShipmentLink] Typed tracking ID ${cleanTrackingId} in input for ${trackingId}`);
                    // Trigger events
                    await page.evaluate((selector) => {
                        const input = document.querySelector(selector);
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        input.dispatchEvent(new Event('change', { bubbles: true }));
                        input.dispatchEvent(new Event('blur', { bubbles: true }));
                        input.dispatchEvent(new KeyboardEvent('keypress', { bubbles: true }));
                        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
                    }, inputSelector);

                    // Verify input
                    const inputValue = await page.evaluate(selector => document.querySelector(selector).value, inputSelector);
                    if (inputValue !== cleanTrackingId) {
                        throw new Error(`Input value mismatch: expected ${cleanTrackingId}, got ${inputValue}`);
                    }
                    console.log(`[ShipmentLink] Verified tracking ID ${cleanTrackingId} in input`);

                    // Submit by calling the onclick function directly
                    await page.evaluate(() => frmSubmit(13, 2));
                    console.log(`[ShipmentLink] Submitted form by calling frmSubmit(13,2) for ${trackingId}`);

                    inputSuccess = true;
                } catch (e) {
                    retryCount++;
                    console.error(`[ShipmentLink] Input or submit error for ${trackingId} (attempt ${retryCount}): ${e.message}`);
                    await page.screenshot({ path: `error_input_${trackingId}_${Date.now()}.png` });
                    await fs.writeFile(`error_input_${trackingId}_${Date.now()}.html`, await page.content());
                    if (retryCount < maxRetries) {
                        await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, retryCount)));
                    } else {
                        throw new Error(`Failed to input tracking ID or submit form after ${maxRetries} attempts: ${e.message}`);
                    }
                }
            }

            // Wait for results to load
            await page.waitForSelector('table.ec-table.ec-table-sm', { timeout: 30000 }).catch(async () => {
                console.warn(`[ShipmentLink] Results table not found for ${trackingId}`);
                await page.screenshot({ path: `error_table_${trackingId}_${Date.now()}.png` });
                await fs.writeFile(`error_table_${trackingId}_${Date.now()}.html`, await page.content());
            });
            await new Promise(resolve => setTimeout(resolve, 5000)); // Delay for data to render
        } catch (e) {
            console.error(`[ShipmentLink] Error entering tracking ID or submitting form for ${trackingId}: ${e.message}`);
            await page.screenshot({ path: `error_search_${trackingId}_${Date.now()}.png` });
            await fs.writeFile(`error_search_${trackingId}_${Date.now()}.html`, await page.content());
            throw new Error(`Failed to input tracking ID or submit form: ${e.message}`);
        }

        // Check for no result
        const noResult = await page.evaluate(() => document.body.innerText.includes('No data found') || document.body.innerText.includes('There is no data') || document.body.innerText.includes('Not found'));
        if (noResult) {
            console.error(`[ShipmentLink] No result found for ${trackingId}`);
            await page.screenshot({ path: `error_noresult_${trackingId}_${Date.now()}.png` });
            throw new Error('No result found');
        }

        // Expand Container Moves section if hidden
        try {
            await page.evaluate(() => {
                if (typeof getDispInfo === 'function') {
                    getDispInfo('CtnMovesTitle', 'CtnMovesInfo');
                }
            });
            console.log(`[ShipmentLink] Expanded Container Moves section for ${trackingId}`);
            await new Promise(resolve => setTimeout(resolve, 2000)); // Wait for expansion
        } catch (e) {
            console.warn(`[ShipmentLink] Error expanding Container Moves for ${trackingId}: ${e.message}`);
        }

        // Extract data
        console.log(`[ShipmentLink] Extracting data for ${trackingId}`);
        const shipmentInfo = await page.evaluate(() => {
            const shipmentInfo = {
                trackingId: '',
                summary: {},
                container: {},
                milestones: []
            };

            // B/L No. and Vessel Voyage
            const headerCells = document.querySelectorAll('td.f12wrdb2');
            if (headerCells.length >= 2) {
                shipmentInfo.summary['Bill of Lading Number'] = headerCells[0].textContent.trim();
                shipmentInfo.summary['Vessel Voyage'] = headerCells[1].textContent.trim();
            }

            // Basic Info
            const basicTh = document.querySelectorAll('th.ec-fs-16');
            const basicTd = document.querySelectorAll('td.ec-fs-16');
            for (let i = 0; i < basicTh.length; i++) {
                const key = basicTh[i].textContent.trim().replace(/:/g, '').trim();
                const value = basicTd[i] ? basicTd[i].textContent.trim() : 'N/A';
                shipmentInfo.summary[key] = value;
            }

            // Containers
            const containerRows = document.querySelectorAll('tr:has(td.ec-fs-16 a)');
            const containers = [];
            containerRows.forEach(row => {
                const cells = row.querySelectorAll('td.ec-fs-16');
                if (cells.length >= 9) {
                    const container = {
                        'Container Number': cells[0].textContent.trim(),
                        'Container Type': cells[1].textContent.trim(),
                        'Seal Number': cells[2].textContent.trim(),
                        'Service Type': cells[3].textContent.trim(),
                        'Quantity': cells[4].textContent.trim(),
                        'Method': cells[5].textContent.trim(),
                        'VGM': cells[6].textContent.trim(),
                        'Current Location': '', // Not directly available, can add if found
                        'Current Status': cells[7].textContent.trim(),
                        'Last Updated': cells[8].textContent.trim()
                    };
                    containers.push(container);
                }
            });
            shipmentInfo.container = containers.length === 1 ? containers[0] : { Containers: containers };

            // Milestones (Container Moves)
            const movesRows = document.querySelectorAll('tr:has(td.ec-fs-16[nowrap])');
            movesRows.forEach(row => {
                const cells = row.querySelectorAll('td.ec-fs-16');
                if (cells.length >= 2) {
                    const milestone = {
                        location: '', // Extract if available in description
                        event: cells[1].textContent.trim(),
                        date: cells[0].textContent.trim(),
                        details: cells[1].textContent.trim()
                    };
                    shipmentInfo.milestones.push(milestone);
                }
            });

            return shipmentInfo;
        });

        shipmentInfo.trackingId = trackingId;
        console.log(`[ShipmentLink] Completed scrape for ${trackingId}`);
        return shipmentInfo;
    } catch (error) {
        console.error(`[ShipmentLink] Error processing ${trackingId}: ${error.message}`);
        await page.screenshot({ path: `error_final_${trackingId}_${Date.now()}.png` });
        await fs.writeFile(`error_final_${trackingId}_${Date.now()}.html`, await page.content());
        throw error;
    } finally {
        if (page) {
            console.log(`[ShipmentLink] Closing page for ${trackingId}`);
            await page.close().catch(e => console.error(`[ShipmentLink] Error closing page for ${trackingId}: ${e.message}`));
        }
    }
}
// Create API and WebSocket
const server = expressApp.listen(0, () => {
    const port = server.address().port;
    console.log(`[Server] Running at http://localhost:${port}`);
    global.serverPort = port;
});

const wss = new WebSocket.Server({ server });

expressApp.post('/track', async (req, res) => {
    console.log('[Server] Received POST /track request');
    const { items, source } = req.body;
    if (!Array.isArray(items) || items.length === 0 || !['maersk', 'one', 'shipmentlink'].includes(source)) {
        console.error('[Server] Invalid items list or source');
        return res.status(400).json({ error: 'Please provide a valid items list and source (maersk, one or shipmentlink)' });
    }

    abortController = new AbortController();
    const results = [];
    let completed = 0;
    const total = items.length;
    let avgTimePerId = 0;
    const maxConcurrent = 5;

    try {
        for (let i = 0; i < items.length; i += maxConcurrent) {
            if (abortController.signal.aborted) {
                console.log('[Server] Request aborted');
                throw new Error('Request aborted');
            }

            const chunk = items.slice(i, i + maxConcurrent);
            console.log(`[Server] Processing chunk of ${chunk.length} items`);

            const chunkPromises = chunk.map(async (item) => {
                const idStartTime = Date.now();
                console.log(`[Server] Processing tracking ID: ${item.trackingId} for ${source}`);
                let browser = null;
                try {
                    browser = await puppeteer.launch({
                        headless: false,
                        args: [
                            '--no-sandbox',
                            '--disable-setuid-sandbox',
                            '--disable-dev-shm-usage',
                            '--disable-gpu',
                            '--disable-web-security',
                            '--ignore-certificate-errors',
                            '--window-size=1280,800',
                            '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
                        ],
                        protocolTimeout: 60000
                    });
                    console.log(`[Server] Launched browser for ${item.trackingId}`);

                    let data;
                    if (source === 'maersk') {
                        data = await trackMaerskShipment(item.trackingId, browser);
                    } else if (source === 'one') {
                        data = await trackONEShipment(item.trackingId, browser);
                    } else if (source === 'shipmentlink') {
                        data = await trackShipmentLink(item.trackingId, browser);
                    }
                    return { company: item.company, trackingId: item.trackingId, data };
                } catch (error) {
                    console.error(`[Server] Error processing ${item.trackingId}: ${error.message}`);
                    if (error.message === 'Request aborted') {
                        throw error;
                    }
                    return { company: item.company, trackingId: item.trackingId, error: error.message };
                } finally {
                    if (browser) {
                        try {
                            await browser.close();
                            console.log(`[Server] Closed browser for ${item.trackingId}`);
                        } catch (closeError) {
                            console.error(`[Server] Error closing browser for ${item.trackingId}: ${closeError.message}`);
                        }
                    }
                }
            });

            const chunkResults = await Promise.allSettled(chunkPromises);
            chunkResults.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    results.push(result.value);
                } else {
                    console.error(`[Server] Error in chunk for ${chunk[index].trackingId}: ${result.reason.message}`);
                    results.push({ company: chunk[index].company, trackingId: chunk[index].trackingId, error: result.reason.message });
                }
                completed++;
                const idTime = (Date.now() - chunk[index].idStartTime) / 1000 || 1;
                avgTimePerId = (avgTimePerId * (completed - 1) + idTime) / completed;
                const remainingTime = Math.round(avgTimePerId * (total - completed));

                console.log(`[Server] Progress update: ${completed}/${total}, remaining ~${remainingTime}s`);
                wss.clients.forEach(client => {
                    if (client.readyState === WebSocket.OPEN) {
                        client.send(JSON.stringify({
                            type: 'progress',
                            completed,
                            total,
                            remainingTime
                        }));
                    }
                });
            });

            if (i + maxConcurrent < items.length) {
                console.log('[Server] Waiting 1s before next chunk');
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }

        console.log('[Server] Completed tracking, sending results');
        res.json(results);
    } catch (error) {
        console.error(`[Server] Error in /track endpoint: ${error.message}`);
        res.status(error.message === 'Request aborted' ? 499 : 500).json({ error: error.message });
    } finally {
        abortController = null;
    }
});

expressApp.post('/cancel', (req, res) => {
    console.log('[Server] Received POST /cancel request');
    if (abortController) {
        abortController.abort();
        console.log('[Server] Tracking request aborted');
        res.json({ message: 'Request aborted' });
    } else {
        console.error('[Server] No active request to cancel');
        res.status(400).json({ error: 'No active request to cancel' });
    }
});

// Create Electron window
function createWindow() {
    console.log('[Electron] Creating Electron window');
    const win = new BrowserWindow({
        width: 1000,
        height: 800,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });

    win.loadFile(path.join(__dirname, 'index.html')).catch(e => console.error('[Electron] Error loading index.html:', e));

    win.webContents.on('did-finish-load', () => {
        console.log('[Electron] Sending server port via IPC');
        win.webContents.send('server-port', global.serverPort);
    });
}

app.whenReady().then(() => {
    console.log('[Electron] Electron app ready');
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
}).catch(e => console.error('[Electron] Error starting app:', e));

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('get-server-port', (event) => {
    console.log('[Electron] Received get-server-port request from renderer');
    event.reply('server-port', global.serverPort);
});