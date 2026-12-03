/**
 * Runs one curriculum job in the background: generate the PDFs, email the download links,
 * and record the result. Used by both the free form (/api/generate) and Premium (/api/premium/generate).
 *
 * If anything fails, the person gets an email saying so, instead of waiting for one that never comes.
 */
const path = require('path');
const fs = require('fs');

const { generateBibleStudy } = require('./bible-study-generator');
const { sendCurriculumEmailWithLinks, sendGenerationFailedEmail } = require('./email-service-s3');
const db = require('./database');

const PDF_KEYS = [
    'bookResearch', 'foundation', 'bibleVersion', 'theology', 'biblicalContext',
    'hermeneutics', 'originalLanguages', 'crossReference',
    'application', 'smallGroup', 'prayer', 'teachingMethods',
    'studentGuide', 'leaderGuide', 'individualGuide'
];

/**
 * @param {string} jobId
 * @param {Object} formData - form fields; formData.isPremium means a curriculum_generations row already exists
 * @param {Map} [statusMap] - optional in-memory status map read by /api/status/:id
 */
async function runGenerationJob(jobId, formData, statusMap) {
    const startTime = new Date();
    const setStatus = (fields) => {
        if (statusMap) statusMap.set(jobId, { startTime, email: formData.email, ...fields });
    };
    const studyFocus = formData.bookTitle || formData.passage || formData.theme || 'Bible Study';

    try {
        console.log(`\n🚀 [${jobId}] Starting background generation...`);
        setStatus({ status: 'generating' });
        if (formData.isPremium) {
            await db.updateGenerationStatus(jobId, 'processing').catch(e =>
                console.error(`⚠️ [${jobId}] Could not mark generation as processing:`, e.message));
        }

        const result = await generateBibleStudy(formData);
        if (!result || result.success === false) {
            throw new Error(result && result.error ? result.error : 'Generation returned no result');
        }
        console.log(`✅ [${jobId}] Bible study generation complete!`);

        setStatus({ status: 'sending_email' });

        const pdfFiles = [];
        for (const key of PDF_KEYS) {
            if (result[key] && result[key].filename) {
                const pdfPath = path.join(__dirname, '../generated-pdfs', result[key].filename);
                if (fs.existsSync(pdfPath)) {
                    pdfFiles.push({
                        name: result[key].filename,
                        title: result[key].title,
                        path: pdfPath,
                        buffer: fs.readFileSync(pdfPath)
                    });
                }
            }
        }
        console.log(`📦 [${jobId}] Found ${pdfFiles.length} PDFs to send`);
        if (pdfFiles.length === 0) {
            throw new Error('No PDFs were produced');
        }

        const emailResult = await sendCurriculumEmailWithLinks({
            toEmail: formData.email,
            passage: formData.passage,
            theme: formData.theme,
            bookTitle: formData.bookTitle,
            pdfs: pdfFiles,
            groupSize: formData.groupSize
        });
        console.log(`✅ [${jobId}] Email sent successfully to ${formData.email}!`);

        // Record the finished study (free studies get their row now; Premium rows already exist)
        try {
            if (formData.isPremium) {
                await db.updateGenerationStatus(jobId, 'completed');
            } else if (formData.userId) {
                await db.createGeneration({
                    userId: formData.userId,
                    jobId: jobId,
                    studyFocus: formData.studyFocus,
                    passage: formData.passage || null,
                    theme: formData.theme || null,
                    bookTitle: formData.bookTitle || null,
                    bookAuthor: formData.bookAuthor || null,
                    denomination: formData.denomination,
                    bibleVersion: formData.bibleVersion,
                    ageGroup: formData.ageGroup,
                    tierAtGeneration: formData.userTier || 'free',
                    billingPeriodStart: null,
                    billingPeriodEnd: null,
                    isOverage: false,
                    overageChargeAmount: null,
                    status: 'completed'
                });
            }
            // Store S3 keys after the row exists so dashboard downloads work
            if (emailResult.s3Keys && emailResult.s3Keys.length > 0) {
                await db.updateGenerationS3Keys(jobId, emailResult.s3Keys);
                console.log(`📦 [${jobId}] S3 keys stored (${emailResult.s3Keys.length} files)`);
            }
            console.log(`📊 [${jobId}] Generation tracked in database`);
        } catch (dbError) {
            console.error(`⚠️ [${jobId}] Failed to track generation in database:`, dbError);
        }

        setStatus({ status: 'completed', completedTime: new Date(), emailSent: true });

    } catch (error) {
        console.error(`❌ [${jobId}] Generation failed:`, error);
        setStatus({ status: 'failed', completedTime: new Date(), error: error.message });

        if (formData.isPremium) {
            await db.updateGenerationStatus(jobId, 'failed', error.message).catch(e =>
                console.error(`⚠️ [${jobId}] Could not mark generation as failed:`, e.message));
        }

        try {
            await sendGenerationFailedEmail({
                toEmail: formData.email,
                studyFocus,
                isPremium: !!formData.isPremium,
                isOverage: !!formData.isOverage
            });
        } catch (mailError) {
            console.error(`❌ [${jobId}] Could not send failure notice:`, mailError.message);
        }
    }
}

module.exports = { runGenerationJob };
