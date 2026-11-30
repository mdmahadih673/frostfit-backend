import express from "express";
import { MongoClient, ObjectId } from "mongodb";
import { randomBytes, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import cors from "cors";
import Stripe from "stripe";
import 'dotenv/config'


const app = express();
const port = process.env.PORT || 5000;
const scrypt = promisify(scryptCallback);

app.use(cors());
app.use("/admin/site-settings/homepage-hero/upload", express.json({ limit: "7mb" }));
app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));

const mongoUrl = process.env.MONGODB_URL;
if (!mongoUrl) throw new Error("MONGODB_URL is missing. Add it to the Vercel project Environment Variables.");
const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 10000 });

export async function connectToMongoDB() {
    try {
        await client.connect();
        console.log("You successfully connected to MongoDB!");
        return client;
    } catch (err) {
        console.error("MongoDB connection failed during backend startup:", err);
        throw err;
    }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db("frostfit");
const users = database.collection("user");
const authSessions = database.collection("session");
const authAccounts = database.collection("account");
const sellerProducts = database.collection("sellerProducts");
const customerOrders = database.collection("customerOrders");
const productReviews = database.collection("productReviews");
const customerAddresses = database.collection("customerAddresses");
const customerSavedItems = database.collection("customerSavedItems");
const siteSettings = database.collection("siteSettings");
const adminActivityLogs = database.collection("adminActivityLogs");
const sellerStoreSettings = database.collection("sellerStoreSettings");
const sellerPayoutRequests = database.collection("sellerPayoutRequests");
const sellerProductUpgrades = database.collection("sellerProductUpgrades");

const privacyPolicy = {
    slug: "privacy",
    title: "Privacy policy",
    eyebrow: "Legal · Privacy",
    description: "This page explains what information FrostFit uses to run accounts, orders, and seller tools, and the choices available to you.",
    sections: [
        {
            label: "01 / Information you provide",
            title: "Account and profile details",
            body: ["When you create or update an account, FrostFit may store your name, email address, phone number, profile image URL, and account role.", "If you shop, we use delivery details you provide, saved items, order contents, order status, and product reviews. Sellers may also provide store details, product listings, inventory, order updates, and payout requests."],
        },
        {
            label: "02 / How information is used",
            title: "Running FrostFit",
            points: ["Create and secure your account and dashboard session.", "Save delivery addresses and items, place orders, and show order or tracking updates.", "Let sellers fulfill orders containing their products and respond to related requests.", "Review product listings and customer feedback, and operate seller and admin tools."],
        },
        {
            label: "03 / Payments and service providers",
            title: "Information shared to provide a service",
            body: ["When a seller buys the one-time product-limit upgrade, Stripe processes the checkout. FrostFit stores the seller reference, amount, currency, payment date, and Stripe payment references. FrostFit does not store full card numbers or security codes.", "A seller can see the customer and delivery details needed to fulfill an order containing that seller’s products. FrostFit administrators can access account, order, and listing information to manage the platform and help with requests.", "FrostFit uses database, authentication, hosting, and payment providers to run the service. Admin-uploaded homepage banner images are stored by ImgBB. Those providers process information needed for their service."],
        },
        {
            label: "04 / Cookies and security",
            title: "Keeping your account signed in",
            body: ["FrostFit uses essential session cookies to keep you signed in and protect account pages. Keep your password private, sign out on shared devices, and contact us if you think someone else accessed your account.", "We use access controls and practical safeguards to protect stored information. No internet service can promise that every transmission or storage system is completely secure."],
        },
        {
            label: "05 / Your choices",
            title: "Review, update, or ask us to remove information",
            body: ["You can review and update available profile details and delivery addresses from your account. To ask about a copy or removal of other account information, contact FrostFit using the email below.", "Some order, payment, or security records may need to remain available to complete transactions, resolve requests, or keep the platform secure."],
        },
    ],
    note: "This policy describes the current FrostFit app features. If the features or data practices change, this page should be updated to match.",
    emailLabel: "Email FrostFit about privacy",
};

const stripeSecretKey = process.env.STRIPE_SECRET_KEY || process.env.STRIP_SECRET_KEY;
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;
const defaultSellerProductPlan = { _id: "sellerProductPlan", freeProductLimit: 5, upgradeAmount: 500, currency: "bdt" };

async function getSellerProductPlan() {
    const saved = await siteSettings.findOne({ _id: "sellerProductPlan" });
    return {
        freeProductLimit: 5,
        upgradeAmount: Number(saved?.upgradeAmount) || defaultSellerProductPlan.upgradeAmount,
        currency: saved?.currency === "usd" ? "usd" : "bdt",
    };
}

function requireCustomerId(req, res, next) {
    const customerId = req.get("x-customer-id")?.trim();
    if (!customerId) {
        return res.status(401).json({ message: "Customer ID required." });
    }
    req.customerId = customerId;
    return next();
}

app.get("/api/privacy-policy", (_req, res) => {
    return res.status(200).json({ policy: privacyPolicy });
});

app.get("/", (_req, res) => {
    return res.status(200).json({ service: "FrostFit backend", status: "ok" });
});

async function requireAdminId(req, res, next) {
    const adminId = req.get("x-admin-id")?.trim();
    if (!adminId) return res.status(401).json({ message: "Admin ID required." });
    try {
        const identityOptions = [{ _id: adminId }, { id: adminId }];
        if (ObjectId.isValid(adminId)) identityOptions.unshift({ _id: new ObjectId(adminId) });
        const admin = await users.findOne({ $and: [{ $or: identityOptions }, { role: "admin" }] }, { projection: { _id: 1 } });
        if (!admin) return res.status(403).json({ message: "Admin access required." });
        req.adminId = adminId;
        return next();
    } catch (err) {
        console.error("Failed to verify admin access:", err);
        return res.status(500).json({ message: "Could not verify admin access." });
    }
}

function normalizeAddress(body = {}) {
    return {
        fullName: typeof body.fullName === "string" ? body.fullName.trim() : "",
        phone: typeof body.phone === "string" ? body.phone.trim() : "",
        address: typeof body.address === "string" ? body.address.trim() : "",
        city: typeof body.city === "string" ? body.city.trim() : "",
        postalCode: typeof body.postalCode === "string" ? body.postalCode.trim() : "",
        note: typeof body.note === "string" ? body.note.trim() : "",
    };
}

function isValidAddress(address) {
    return Boolean(address.fullName && address.phone && address.address && address.city)
        && address.fullName.length <= 120
        && address.phone.length <= 40
        && address.address.length <= 300
        && address.city.length <= 100
        && address.postalCode.length <= 24
        && address.note.length <= 500;
}

function profileUserFilter(customerId) {
    const alternatives = [{ _id: customerId }, { id: customerId }];
    if (ObjectId.isValid(customerId)) alternatives.unshift({ _id: new ObjectId(customerId) });
    return { $or: alternatives };
}

async function recordAdminActivity({ adminId, action, target, details = {} }) {
    const admin = await users.findOne(profileUserFilter(adminId), { projection: { name: 1, email: 1 } });
    await adminActivityLogs.insertOne({
        action,
        actor: { id: adminId, name: String(admin?.name ?? "Admin"), email: String(admin?.email ?? "") },
        target,
        details,
        createdAt: new Date(),
    });
}

async function hashAuthPassword(password) {
    const salt = randomBytes(16).toString("hex");
    const derivedKey = await scrypt(password.normalize("NFKC"), salt, 64, {
        N: 16384,
        r: 16,
        p: 1,
        maxmem: 128 * 16384 * 16 * 2,
    });
    return `${salt}:${derivedKey.toString("hex")}`;
}

async function isActiveSeller(sellerId) {
    return Boolean(await users.findOne({ ...profileUserFilter(sellerId), role: "seller", sellerStatus: { $ne: "suspended" } }, { projection: { _id: 1 } }));
}

async function requireActiveSeller(req, res, next) {
    const sellerId = req.get("x-seller-id")?.trim();
    if (!sellerId) return res.status(401).json({ message: "Seller ID required." });
    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        req.sellerId = sellerId;
        return next();
    } catch (err) {
        console.error("Failed to verify seller access:", err);
        return res.status(500).json({ message: "Could not verify seller access." });
    }
}

async function getSellerPayoutSummary(sellerId) {
    const sellerItems = await sellerProducts.find({ sellerId }, { projection: { _id: 1 } }).toArray();
    const productIds = sellerItems.map((item) => String(item._id));
    const orders = productIds.length
        ? await customerOrders.find({ "items.productId": { $in: productIds }, status: { $in: ["delivered", "completed"] }, "returnRequest.status": { $ne: "refunded" } }).toArray()
        : [];
    const earned = orders.reduce((sum, order) => sum + (Array.isArray(order.items) ? order.items
        .filter((item) => productIds.includes(String(item.productId)))
        .reduce((itemsTotal, item) => itemsTotal + (Number(item.unitPrice) || 0) * (Number(item.quantity) || 1), 0) : 0), 0);
    const [requests, commitments] = await Promise.all([
        sellerPayoutRequests.find({ sellerId }).sort({ createdAt: -1 }).limit(100).toArray(),
        sellerPayoutRequests.aggregate([
            { $match: { sellerId, status: { $in: ["pending", "processing", "paid", "completed"] } } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
        ]).toArray(),
    ]);
    const committed = Number(commitments[0]?.total) || 0;
    return {
        earned,
        committed,
        available: Math.max(0, earned - committed),
        requests: requests.map((request) => ({ ...request, _id: String(request._id) })),
    };
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nonEmptyStrings(values) {
    return values.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim());
}



app.get("/", (_req, res) => {
    res.send("Hello World!");
});

app.get("/site-settings/homepage-hero", async (_req, res) => {
    try {
        const settings = await siteSettings.findOne({ _id: "homepage" }, { projection: { heroBannerImageUrl: 1, heroBannerSlides: 1 } });
        const imageUrl = typeof settings?.heroBannerImageUrl === "string" ? settings.heroBannerImageUrl : "";
        const slides = Array.isArray(settings?.heroBannerSlides) && settings.heroBannerSlides.length
            ? settings.heroBannerSlides
            : [{ id: "winter-2026", imageUrl }];
        return res.status(200).json({ slides });
    } catch (err) {
        console.error("Failed to load homepage hero settings:", err);
        return res.status(500).json({ message: "Failed to load homepage banner." });
    }
});

app.patch("/admin/site-settings/homepage-hero", requireAdminId, async (req, res) => {
    const incomingSlides = req.body?.slides;
    if (!Array.isArray(incomingSlides) || incomingSlides.length < 1 || incomingSlides.length > 8) return res.status(400).json({ message: "Add between 1 and 8 banner slides." });
    const slides = [];
    const ids = new Set();
    for (const item of incomingSlides) {
        const id = typeof item?.id === "string" ? item.id.trim() : "";
        const imageUrl = typeof item?.imageUrl === "string" ? item.imageUrl.trim() : "";
        if (!id || id.length > 100 || ids.has(id)) return res.status(400).json({ message: "Every slide needs a unique ID." });
        if (!imageUrl || imageUrl.length > 2000) return res.status(400).json({ message: "Each slide needs an image URL under 2000 characters." });
        try {
            const parsed = new URL(imageUrl);
            if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Unsupported protocol");
            if (["ibb.co", "www.ibb.co", "imgbb.com", "www.imgbb.com"].includes(parsed.hostname.toLowerCase())) {
                return res.status(400).json({ message: "Use the direct image URL from ImgBB (usually i.ibb.co), not its share page link." });
            }
        } catch {
            return res.status(400).json({ message: "Each slide needs a valid public image URL." });
        }
        ids.add(id);
        const eyebrow = typeof item.eyebrow === "string" ? item.eyebrow.trim() : "";
        const headline = typeof item.headline === "string" ? item.headline.trim() : "";
        const description = typeof item.description === "string" ? item.description.trim() : "";
        const sideText = typeof item.sideText === "string" ? item.sideText.trim() : "";
        if (eyebrow.length > 100 || headline.length > 180 || description.length > 500 || sideText.length > 100) {
            return res.status(400).json({ message: "Slide text is too long. Shorten it and try again." });
        }
        const colors = {};
        for (const field of ["eyebrowColor", "headlineColor", "headlineAccentColor", "descriptionColor", "sideTextColor"]) {
            const value = typeof item[field] === "string" ? item[field].trim() : "";
            if (!/^#[\da-fA-F]{6}$/.test(value)) return res.status(400).json({ message: "Text colors must be valid six-digit hex colors." });
            colors[field] = value.toLowerCase();
        }
        slides.push({ id, imageUrl, eyebrow, headline, description, sideText, ...colors });
    }
    try {
        await siteSettings.updateOne(
            { _id: "homepage" },
            { $set: { heroBannerSlides: slides, updatedAt: new Date(), updatedBy: req.adminId }, $unset: { heroBannerImageUrl: "" } },
            { upsert: true },
        );
        return res.status(200).json({ message: "Homepage banner slides saved.", slides });
    } catch (err) {
        console.error("Failed to save homepage hero settings:", err);
        return res.status(500).json({ message: "Failed to save homepage banner." });
    }
});

app.post("/admin/site-settings/homepage-hero/upload", requireAdminId, async (req, res) => {
    const apiKey = process.env.IMGBB_API_KEY;
    const imageBase64 = typeof req.body?.imageBase64 === "string" ? req.body.imageBase64 : "";
    const mimeType = typeof req.body?.mimeType === "string" ? req.body.mimeType.toLowerCase() : "";
    const filename = typeof req.body?.filename === "string" ? req.body.filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) : "homepage-hero";
    if (!apiKey) return res.status(503).json({ message: "Image upload is not configured on the server." });
    if (!imageBase64 || imageBase64.length > 7 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) {
        return res.status(400).json({ message: "Choose an image smaller than 5 MB." });
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) return res.status(400).json({ message: "Use a JPG, PNG, or WebP image." });

    const bytes = Buffer.from(imageBase64, "base64");
    if (!bytes.length || bytes.length > 5 * 1024 * 1024) return res.status(400).json({ message: "Choose an image smaller than 5 MB." });
    const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    if (!(mimeType === "image/png" && isPng) && !(mimeType === "image/jpeg" && isJpeg) && !(mimeType === "image/webp" && isWebp)) {
        return res.status(400).json({ message: "The selected file is not a valid image of that type." });
    }

    try {
        const form = new FormData();
        form.append("image", new Blob([bytes], { type: mimeType }), filename || "homepage-hero");
        const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(25000),
        });
        const body = await response.json().catch(() => null);
        const imageUrl = body?.success === true && typeof body?.data?.url === "string" ? body.data.url : "";
        if (!response.ok || !imageUrl.startsWith("https://")) {
            console.error("ImgBB upload failed with status:", response.status);
            return res.status(502).json({ message: "Image upload failed. Please try again." });
        }
        return res.status(200).json({ message: "Image uploaded. Save the banner to publish it.", imageUrl });
    } catch {
        console.error("Homepage hero image upload failed.");
        return res.status(502).json({ message: "Could not reach image storage. Please try again." });
    }
});

// GET /products - Search and filter products for the storefront.
app.get("/products", async (req, res) => {
    try {
        const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
        const season = typeof req.query.season === "string" ? req.query.season.trim() : "";
        const gender = typeof req.query.gender === "string" ? req.query.gender.trim() : "";
        const size = typeof req.query.size === "string" ? req.query.size.trim() : "";
        const inStock = req.query.inStock === "true";
        const sort = typeof req.query.sort === "string" ? req.query.sort.trim() : "newest";
        const baseFilter = {};
        if (season && season.toLowerCase() !== "all") {
            baseFilter["details.season"] = { $regex: new RegExp(`^${escapeRegex(season)}$`, "i") };
        }

        const facetFilter = { status: "active", ...baseFilter };
        const queryFilter = { ...facetFilter };
        if (q) {
            const pattern = new RegExp(escapeRegex(q), "i");
            queryFilter.$or = [
                { name: pattern }, { brand: pattern }, { sku: pattern },
                { description: pattern }, { "details.material": pattern },
            ];
        }
        if (gender && gender.toLowerCase() !== "all") {
            queryFilter["details.gender"] = { $regex: new RegExp(`^${escapeRegex(gender)}$`, "i") };
        }
        if (size && size.toLowerCase() !== "all") {
            queryFilter.variants = {
                $elemMatch: {
                    size: { $regex: new RegExp(`^${escapeRegex(size)}$`, "i") },
                    ...(inStock ? { stock: { $gt: 0 } } : {}),
                },
            };
        } else if (inStock) {
            queryFilter["variants.stock"] = { $gt: 0 };
        }

        const sortStage = sort === "price-asc"
            ? { _effectivePrice: 1, createdAt: -1 }
            : sort === "price-desc"
                ? { _effectivePrice: -1, createdAt: -1 }
                : { createdAt: -1 };
        const [products, totalCount, rawSeasons, rawGenders, rawSizes] = await Promise.all([
            sellerProducts.aggregate([
                { $match: queryFilter },
                { $addFields: { _effectivePrice: {
                    $cond: [
                        { $and: [{ $gt: ["$pricing.discountPrice", 0] }, { $lt: ["$pricing.discountPrice", "$pricing.price"] }] },
                        "$pricing.discountPrice",
                        { $ifNull: ["$pricing.price", 0] },
                    ],
                } } },
                { $sort: sortStage },
                { $project: { _effectivePrice: 0 } },
            ]).toArray(),
            sellerProducts.countDocuments(queryFilter),
            sellerProducts.distinct("details.season", facetFilter),
            sellerProducts.distinct("details.gender", facetFilter),
            sellerProducts.distinct("variants.size", facetFilter),
        ]);
        return res.status(200).json({
            products: products.map((product) => ({ ...product, _id: String(product._id) })),
            totalCount,
            facets: {
                seasons: [...new Set(nonEmptyStrings(rawSeasons))].sort((a, b) => a.localeCompare(b)),
                genders: [...new Set(nonEmptyStrings(rawGenders))].sort((a, b) => a.localeCompare(b)),
                sizes: [...new Set(nonEmptyStrings(rawSizes))],
            },
        });
    } catch (err) {
        console.error("Failed to query products:", err);
        return res.status(500).json({ message: "Failed to load products from API." });
    }
});

// GET /customer-addresses - List addresses belonging to the customer ID header
app.get("/customer-addresses", requireCustomerId, async (req, res) => {
    try {
        const addresses = await customerAddresses
            .find({ customerId: req.customerId })
            .sort({ isDefault: -1, updatedAt: -1 })
            .toArray();
        return res.status(200).json({
            addresses: addresses.map((address) => ({ ...address, _id: String(address._id) })),
        });
    } catch (err) {
        console.error("Failed to fetch customer addresses:", err);
        return res.status(500).json({ message: "Failed to load addresses." });
    }
});

// POST /customer-addresses - Save an address for the customer ID header
app.post("/customer-addresses", requireCustomerId, async (req, res) => {
    const address = normalizeAddress(req.body);
    if (!isValidAddress(address)) {
        return res.status(400).json({ message: "Enter a name, phone, street address, and city. Keep each field within its limit." });
    }

    try {
        const currentCount = await customerAddresses.countDocuments({ customerId: req.customerId });
        const isDefault = req.body?.isDefault === true || currentCount === 0;
        if (isDefault) {
            await customerAddresses.updateMany({ customerId: req.customerId }, { $set: { isDefault: false } });
        }

        const now = new Date();
        const document = {
            customerId: req.customerId,
            ...address,
            isDefault,
            createdAt: now,
            updatedAt: now,
        };
        const result = await customerAddresses.insertOne(document);
        return res.status(201).json({
            message: "Address saved.",
            address: { ...document, _id: String(result.insertedId) },
        });
    } catch (err) {
        console.error("Failed to save customer address:", err);
        return res.status(500).json({ message: "Failed to save address." });
    }
});

// PATCH /customer-addresses - Update an owned address or make it the default
app.patch("/customer-addresses", requireCustomerId, async (req, res) => {
    const addressId = typeof req.body?.addressId === "string" ? req.body.addressId : "";
    if (!ObjectId.isValid(addressId)) {
        return res.status(400).json({ message: "A valid addressId is required." });
    }

    const address = normalizeAddress(req.body);
    if (!isValidAddress(address)) {
        return res.status(400).json({ message: "Enter a name, phone, street address, and city. Keep each field within its limit." });
    }

    try {
        const filter = { _id: new ObjectId(addressId), customerId: req.customerId };
        const existing = await customerAddresses.findOne(filter);
        if (!existing) return res.status(404).json({ message: "Address not found." });

        const isDefault = req.body?.isDefault === true;
        if (isDefault) {
            await customerAddresses.updateMany({ customerId: req.customerId }, { $set: { isDefault: false } });
        }

        await customerAddresses.updateOne(filter, {
            $set: { ...address, isDefault, updatedAt: new Date() },
        });
        const updatedAddress = await customerAddresses.findOne(filter);
        if (!updatedAddress) return res.status(404).json({ message: "Address not found." });
        return res.status(200).json({
            message: "Address updated.",
            address: { ...updatedAddress, _id: String(updatedAddress._id) },
        });
    } catch (err) {
        console.error("Failed to update customer address:", err);
        return res.status(500).json({ message: "Failed to update address." });
    }
});

// DELETE /customer-addresses/:addressId - Delete an address owned by this customer
app.delete("/customer-addresses/:addressId", requireCustomerId, async (req, res) => {
    const { addressId } = req.params;
    if (!ObjectId.isValid(addressId)) {
        return res.status(400).json({ message: "A valid addressId is required." });
    }

    try {
        const filter = { _id: new ObjectId(addressId), customerId: req.customerId };
        const result = await customerAddresses.findOneAndDelete(filter);
        if (!result) return res.status(404).json({ message: "Address not found." });

        if (result.isDefault === true) {
            const nextAddress = await customerAddresses
                .find({ customerId: req.customerId })
                .sort({ updatedAt: -1 })
                .limit(1)
                .next();
            if (nextAddress) {
                await customerAddresses.updateOne(
                    { _id: nextAddress._id, customerId: req.customerId },
                    { $set: { isDefault: true, updatedAt: new Date() } },
                );
            }
        }

        return res.status(200).json({ message: "Address removed." });
    } catch (err) {
        console.error("Failed to remove customer address:", err);
        return res.status(500).json({ message: "Failed to remove address." });
    }
});

// Customer profile. Email and role are read-only; name, phone, and image can be updated.
app.get("/api/customer/profile", requireCustomerId, async (req, res) => {
    try {
        const user = await users.findOne(profileUserFilter(req.customerId), {
            projection: { name: 1, email: 1, image: 1, phone: 1, emailVerified: 1, role: 1 },
        });
        if (!user) return res.status(404).json({ message: "Customer profile not found." });
        return res.status(200).json({
            profile: {
                customerId: req.customerId,
                name: String(user.name ?? ""),
                email: String(user.email ?? ""),
                phone: String(user.phone ?? ""),
                image: typeof user.image === "string" ? user.image : "",
                emailVerified: user.emailVerified === true,
                role: String(user.role ?? "customer"),
            },
        });
    } catch (err) {
        console.error("Failed to load customer profile:", err);
        return res.status(500).json({ message: "Failed to load profile." });
    }
});

app.patch("/api/customer/profile", requireCustomerId, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const image = typeof req.body?.image === "string" ? req.body.image.trim() : "";
    if (name.length < 2 || name.length > 100) {
        return res.status(400).json({ message: "Name must be between 2 and 100 characters." });
    }
    if (!phone || phone.length > 40) {
        return res.status(400).json({ message: "Enter a phone number no longer than 40 characters." });
    }
    if (image.length > 2048) {
        return res.status(400).json({ message: "Profile image URL is too long." });
    }
    if (image) {
        try {
            const imageUrl = new URL(image);
            if (!["http:", "https:"].includes(imageUrl.protocol)) throw new Error("Unsupported protocol");
        } catch {
            return res.status(400).json({ message: "Profile image must be a valid http or https URL." });
        }
    }

    try {
        const filter = profileUserFilter(req.customerId);
        const user = await users.findOne(filter, { projection: { _id: 1 } });
        if (!user) return res.status(404).json({ message: "Customer profile not found." });
        await users.updateOne(filter, {
            $set: { name, phone, image, updatedAt: new Date() },
        });
        return res.status(200).json({ message: "Profile updated successfully." });
    } catch (err) {
        console.error("Failed to update customer profile:", err);
        return res.status(500).json({ message: "Failed to update profile." });
    }
});

app.get("/admin/seller-product-plan", requireAdminId, async (_req, res) => {
    try {
        const plan = await getSellerProductPlan();
        return res.status(200).json({ ...plan, stripeConfigured: Boolean(stripe) });
    } catch (err) {
        console.error("Failed to read seller product plan:", err);
        return res.status(500).json({ message: "Failed to load seller product plan." });
    }
});

app.get("/admin/seller-product-upgrades", requireAdminId, async (_req, res) => {
    try {
        const [storedPayments, revenueByCurrency] = await Promise.all([
            sellerProductUpgrades.find({}).sort({ paidAt: -1 }).limit(250).toArray(),
            sellerProductUpgrades.aggregate([
                { $group: { _id: "$currency", total: { $sum: "$amount" }, count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]).toArray(),
        ]);
        const payments = await Promise.all(storedPayments.map(async (payment) => {
            if (payment.stripeChargeId || payment.stripePaymentIntentId || !stripe || !payment.stripeSessionId) return payment;
            try {
                const session = await stripe.checkout.sessions.retrieve(String(payment.stripeSessionId), { expand: ["payment_intent.latest_charge"] });
                let paymentIntent = session.payment_intent;
                if (typeof paymentIntent === "string") paymentIntent = await stripe.paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] });
                const paymentIntentId = typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
                const latestCharge = paymentIntent && typeof paymentIntent !== "string" ? paymentIntent.latest_charge : null;
                const chargeId = typeof latestCharge === "string" ? latestCharge : latestCharge?.id;
                const transactionId = chargeId || paymentIntentId;
                if (!transactionId) return payment;
                await sellerProductUpgrades.updateOne({ _id: payment._id }, { $set: {
                    ...(chargeId ? { stripeChargeId: chargeId } : {}),
                    ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
                } });
                return { ...payment, ...(chargeId ? { stripeChargeId: chargeId } : {}), ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}) };
            } catch (err) {
                console.warn("Could not retrieve Stripe transaction reference:", err.message);
                return payment;
            }
        }));
        const sellerIds = [...new Set(payments.map((payment) => String(payment.sellerId ?? "" )).filter(Boolean))];
        const sellers = await Promise.all(sellerIds.map((sellerId) => users.findOne(profileUserFilter(sellerId), { projection: { name: 1, email: 1 } })));
        const sellersById = new Map(sellerIds.map((sellerId, index) => [sellerId, sellers[index]]));
        return res.status(200).json({
            payments: payments.map((payment) => {
                const seller = sellersById.get(String(payment.sellerId));
                return {
                    id: String(payment._id),
                    sellerId: String(payment.sellerId ?? ""),
                    sellerName: String(seller?.name ?? "Seller account"),
                    sellerEmail: String(seller?.email ?? ""),
                    amount: Number(payment.amount) || 0,
                    currency: String(payment.currency ?? "bdt").toLowerCase(),
                    transactionId: String(payment.stripeChargeId ?? payment.stripePaymentIntentId ?? ""),
                    stripeSessionId: String(payment.stripeSessionId ?? payment._id),
                    paidAt: payment.paidAt instanceof Date ? payment.paidAt.toISOString() : payment.paidAt ?? null,
                    status: "paid",
                };
            }),
            summary: {
                totalPayments: revenueByCurrency.reduce((sum, item) => sum + (Number(item.count) || 0), 0),
                revenueByCurrency: revenueByCurrency.map((item) => ({ currency: String(item._id ?? "bdt"), total: Number(item.total) || 0, count: Number(item.count) || 0 })),
            },
        });
    } catch (err) {
        console.error("Failed to load seller upgrade payments:", err);
        return res.status(500).json({ message: "Failed to load seller upgrade payments." });
    }
});

app.patch("/admin/seller-product-plan", requireAdminId, async (req, res) => {
    const upgradeAmount = Number(req.body?.upgradeAmount);
    const currency = typeof req.body?.currency === "string" ? req.body.currency.toLowerCase() : "";
    if (!Number.isFinite(upgradeAmount) || upgradeAmount < 1 || upgradeAmount > 1000000 || Math.round(upgradeAmount * 100) !== upgradeAmount * 100) {
        return res.status(400).json({ message: "Upgrade fee must be between 1 and 1,000,000 with up to two decimal places." });
    }
    if (!["bdt", "usd"].includes(currency)) return res.status(400).json({ message: "Currency must be BDT or USD." });
    try {
        const settings = { _id: defaultSellerProductPlan._id, freeProductLimit: 5, upgradeAmount, currency, updatedAt: new Date(), updatedBy: req.adminId };
        await siteSettings.updateOne({ _id: settings._id }, { $set: settings }, { upsert: true });
        return res.status(200).json({ ...settings, stripeConfigured: Boolean(stripe) });
    } catch (err) {
        console.error("Failed to update seller product plan:", err);
        return res.status(500).json({ message: "Failed to save seller product plan." });
    }
});

app.get("/api/seller/product-plan", requireActiveSeller, async (req, res) => {
    try {
        const [seller, productCount, plan] = await Promise.all([
            users.findOne(profileUserFilter(req.sellerId), { projection: { sellerProductUnlimited: 1 } }),
            sellerProducts.countDocuments({ sellerId: req.sellerId }),
            getSellerProductPlan(),
        ]);
        const hasUnlimited = Boolean(seller?.sellerProductUnlimited);
        return res.status(200).json({
            ...plan,
            productCount,
            hasUnlimited,
            remaining: hasUnlimited ? null : Math.max(0, plan.freeProductLimit - productCount),
            checkoutEnabled: Boolean(stripe),
        });
    } catch (err) {
        console.error("Failed to load seller product plan:", err);
        return res.status(500).json({ message: "Failed to load product plan." });
    }
});

app.post("/api/seller/product-plan/checkout", requireActiveSeller, async (req, res) => {
    if (!stripe) return res.status(503).json({ message: "Set STRIPE_SECRET_KEY or STRIP_SECRET_KEY in the backend environment to enable Checkout." });
    try {
        const [seller, plan] = await Promise.all([
            users.findOne(profileUserFilter(req.sellerId)),
            getSellerProductPlan(),
        ]);
        if (!seller) return res.status(404).json({ message: "Seller account not found." });
        if (seller.sellerProductUnlimited) return res.status(409).json({ message: "This seller already has unlimited product access." });

        const existingSessionId = seller.sellerProductCheckoutSessionId;
        if (existingSessionId) {
            try {
                const existingSession = await stripe.checkout.sessions.retrieve(existingSessionId);
                if (existingSession.status === "open" && existingSession.url
                    && seller.sellerProductCheckoutAmount === plan.upgradeAmount
                    && seller.sellerProductCheckoutCurrency === plan.currency) {
                    return res.status(200).json({ url: existingSession.url });
                }
                if (existingSession.status === "complete") return res.status(409).json({ message: "Payment is being confirmed. Refresh this page in a few seconds." });
                if (existingSession.status === "open") await stripe.checkout.sessions.expire(existingSessionId);
            } catch (lookupError) {
                console.warn("Unable to reuse prior Stripe checkout session:", lookupError.message);
            }
        }

        const appUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
        const session = await stripe.checkout.sessions.create({
            mode: "payment",
            line_items: [{
                quantity: 1,
                price_data: {
                    currency: plan.currency,
                    unit_amount: Math.round(plan.upgradeAmount * 100),
                    product_data: {
                        name: "FrostFit unlimited product plan",
                        description: "One-time payment for unlimited seller product listings",
                    },
                },
            }],
            metadata: { sellerId: req.sellerId, upgradeType: "unlimited_products" },
            client_reference_id: req.sellerId,
            ...(typeof seller.email === "string" ? { customer_email: seller.email } : {}),
            success_url: `${appUrl}/dashboard/products/new?upgrade=success&session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${appUrl}/dashboard/products/new?upgrade=cancelled`,
        });
        await users.updateOne(profileUserFilter(req.sellerId), { $set: {
            sellerProductCheckoutSessionId: session.id,
            sellerProductCheckoutAmount: plan.upgradeAmount,
            sellerProductCheckoutCurrency: plan.currency,
        } });
        return res.status(201).json({ url: session.url });
    } catch (err) {
        console.error("Failed to create seller plan checkout:", err);
        return res.status(500).json({ message: "Could not start Stripe Checkout." });
    }
});

async function fulfillSellerProductUpgrade(session) {
    if (session.payment_status !== "paid" || session.mode !== "payment" || session.metadata?.upgradeType !== "unlimited_products") return false;
    const sellerId = session.metadata?.sellerId;
    if (!sellerId || session.client_reference_id !== sellerId) throw new Error("Invalid seller reference.");
    const seller = await users.findOne({ ...profileUserFilter(sellerId), role: "seller" });
    if (!seller) throw new Error("Seller account not found.");
    const alreadyApplied = await sellerProductUpgrades.findOne({ _id: session.id });
    if (alreadyApplied) return true;
    if (seller.sellerProductCheckoutSessionId !== session.id) throw new Error("Checkout session does not match the seller's pending upgrade.");
    const detailedSession = stripe
        ? await stripe.checkout.sessions.retrieve(session.id, { expand: ["payment_intent.latest_charge"] })
        : session;
    const paymentIntent = detailedSession.payment_intent;
    const paymentIntentId = typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
    const latestCharge = paymentIntent && typeof paymentIntent !== "string" ? paymentIntent.latest_charge : null;
    const chargeId = typeof latestCharge === "string" ? latestCharge : latestCharge?.id;
    const expectedAmount = Math.round(Number(seller.sellerProductCheckoutAmount) * 100);
    if (detailedSession.amount_total !== expectedAmount || detailedSession.currency !== seller.sellerProductCheckoutCurrency) throw new Error("Payment amount does not match the pending upgrade.");
    const paidAt = new Date();
    await sellerProductUpgrades.updateOne({ _id: session.id }, { $setOnInsert: {
        sellerId,
        amount: detailedSession.amount_total / 100,
        currency: detailedSession.currency,
        stripeSessionId: session.id,
        ...(chargeId ? { stripeChargeId: chargeId } : {}),
        ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
        paidAt,
    } }, { upsert: true });
    await users.updateOne(profileUserFilter(sellerId), {
        $set: { sellerProductUnlimited: true, sellerProductUpgradePaidAt: paidAt, sellerProductUpgradeSessionId: session.id },
        $unset: { sellerProductCheckoutSessionId: "", sellerProductCheckoutAmount: "", sellerProductCheckoutCurrency: "" },
    });
    return true;
}

app.get("/api/seller/product-plan/verify-checkout", requireActiveSeller, async (req, res) => {
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
    if (!sessionId) return res.status(400).json({ message: "Checkout session ID is required." });
    if (!stripe) return res.status(503).json({ message: "Stripe is not configured on the server." });
    try {
        const seller = await users.findOne(profileUserFilter(req.sellerId), { projection: { sellerProductCheckoutSessionId: 1, sellerProductUpgradeSessionId: 1 } });
        if (seller?.sellerProductCheckoutSessionId !== sessionId && seller?.sellerProductUpgradeSessionId !== sessionId) {
            return res.status(404).json({ message: "This checkout session does not belong to your seller account." });
        }
        const session = await stripe.checkout.sessions.retrieve(sessionId);
        if (session.metadata?.sellerId !== req.sellerId || session.client_reference_id !== req.sellerId) {
            return res.status(403).json({ message: "Checkout session seller could not be verified." });
        }
        const verified = await fulfillSellerProductUpgrade(session);
        if (!verified) return res.status(409).json({ message: "Payment is still processing. Refresh this page shortly." });
        return res.status(200).json({ verified: true });
    } catch (err) {
        console.error("Failed to verify seller checkout:", err);
        return res.status(500).json({ message: err instanceof Error ? err.message : "Could not verify payment." });
    }
});

app.post("/stripe/webhook", async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send("Stripe webhook is not configured.");
    const signature = req.get("stripe-signature");
    if (!signature || !Buffer.isBuffer(req.rawBody)) return res.status(400).send("Missing Stripe signature or raw request body.");
    let event;
    try {
        event = stripe.webhooks.constructEvent(req.rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        console.warn("Stripe webhook signature verification failed:", err.message);
        return res.status(400).send("Invalid Stripe webhook signature.");
    }
    if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) return res.status(200).json({ received: true });

    const session = event.data.object;
    try {
        await fulfillSellerProductUpgrade(session);
        return res.status(200).json({ received: true });
    } catch (err) {
        console.error("Failed to fulfill seller product upgrade:", err);
        return res.status(500).send("Failed to fulfill seller product upgrade.");
    }
});

app.post("/seller-products", async (req, res) => {
    const productDetails = req.body;

    if (!productDetails || typeof productDetails !== "object" || Array.isArray(productDetails)) {
        return res.status(400).json({ message: "Request body must be a product object." });
    }

    if (typeof productDetails.sellerId !== "string" || !productDetails.sellerId.trim()) {
        return res.status(400).json({ message: "sellerId is required." });
    }

    const sellerId = req.get("x-seller-id")?.trim();
    if (!sellerId || sellerId !== productDetails.sellerId.trim()) return res.status(401).json({ message: "Seller identity is required." });

    const newProduct = {
        ...productDetails,
        sellerId: productDetails.sellerId.trim(),
        status: "pending",
        reviewReason: "",
        reviewedBy: "",
        reviewedAt: null,
        createdAt: new Date(),
    };
    delete newProduct._id;

    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const [seller, productCount, plan] = await Promise.all([
            users.findOne(profileUserFilter(sellerId), { projection: { sellerProductUnlimited: 1 } }),
            sellerProducts.countDocuments({ sellerId }),
            getSellerProductPlan(),
        ]);
        if (!seller?.sellerProductUnlimited && productCount >= plan.freeProductLimit) {
            return res.status(402).json({
                code: "PRODUCT_LIMIT_REACHED",
                message: `Your free plan includes ${plan.freeProductLimit} products. Upgrade once to add unlimited products.`,
                productCount,
                freeProductLimit: plan.freeProductLimit,
                upgradeAmount: plan.upgradeAmount,
                currency: plan.currency,
            });
        }
        const result = await sellerProducts.insertOne(newProduct);
        return res.status(201).json({
            message: "Seller product created successfully.",
            product: { ...newProduct, _id: result.insertedId },
        });
    } catch (err) {
        console.error("Failed to create seller product:", err);
        return res.status(500).json({ message: "Failed to create seller product." });
    }
});

app.get("/seller-products", async (_req, res) => {
    try {
        const products = await sellerProducts
            .find({ status: "active" })
            .sort({ createdAt: -1 })
            .toArray();

        return res.status(200).json({ products });
    } catch (err) {
        console.error("Failed to fetch products:", err);
        return res.status(500).json({ message: "Failed to fetch products." });
    }
});

app.get("/admin/seller-products", requireAdminId, async (_req, res) => {
    try {
        const products = await sellerProducts.find({}).sort({ createdAt: -1 }).toArray();
        return res.status(200).json({ products: products.map((product) => ({ ...product, _id: String(product._id) })) });
    } catch (err) {
        console.error("Failed to fetch admin catalog:", err);
        return res.status(500).json({ message: "Failed to load the admin catalog." });
    }
});

app.patch("/admin/seller-products/:productId/review", requireAdminId, async (req, res) => {
    const { productId } = req.params;
    const decision = typeof req.body?.decision === "string" ? req.body.decision.trim() : "";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!ObjectId.isValid(productId)) return res.status(400).json({ message: "A valid productId is required." });
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ message: "Decision must be approved or rejected." });
    if (decision === "rejected" && (reason.length < 5 || reason.length > 500)) return res.status(400).json({ message: "Add a rejection reason between 5 and 500 characters." });

    try {
        const productIdObject = new ObjectId(productId);
        const existing = await sellerProducts.findOne({ _id: productIdObject });
        if (!existing) return res.status(404).json({ message: "Product not found." });
        if (existing.status !== "pending") return res.status(409).json({ message: "Only pending products can be reviewed." });
        const now = new Date();
        const set = {
            status: decision === "approved" ? "active" : "rejected",
            reviewReason: decision === "rejected" ? reason : "",
            reviewedBy: req.adminId,
            reviewedAt: now,
            updatedAt: now,
        };
        const result = await sellerProducts.findOneAndUpdate(
            { _id: productIdObject, status: "pending" },
            { $set: set },
            { returnDocument: "after" },
        );
        if (!result) return res.status(409).json({ message: "This product has already been reviewed." });
        await recordAdminActivity({
            adminId: req.adminId,
            action: decision === "approved" ? "product_approved" : "product_rejected",
            target: { id: productId, name: String(existing.name ?? "Untitled product"), sellerId: String(existing.sellerId ?? "") },
            details: decision === "rejected" ? { reason } : {},
        });
        return res.status(200).json({ message: decision === "approved" ? "Product approved." : "Product rejected.", product: { ...result, _id: String(result._id) } });
    } catch (err) {
        console.error("Failed to review product:", err);
        return res.status(500).json({ message: "Failed to review product." });
    }
});

app.patch("/admin/seller-products/:productId/catalog", requireAdminId, async (req, res) => {
    const { productId } = req.params;
    if (!ObjectId.isValid(productId)) return res.status(400).json({ message: "A valid productId is required." });
    const set = { updatedAt: new Date() };
    const body = req.body ?? {};
    if (body.categoryId !== undefined) {
        if (typeof body.categoryId !== "string" || !body.categoryId.trim() || body.categoryId.trim().length > 80) return res.status(400).json({ message: "Category must be between 1 and 80 characters." });
        set.categoryId = body.categoryId.trim();
    }
    if (body.season !== undefined) {
        const season = typeof body.season === "string" ? body.season.trim() : "";
        if (!["Winter", "Summer", "Autumn", "Spring", "All season"].includes(season)) return res.status(400).json({ message: "Choose a valid product season." });
        set["details.season"] = season;
    }
    if (body.discountPrice !== undefined) {
        if (typeof body.discountPrice !== "number" || !Number.isFinite(body.discountPrice) || body.discountPrice < 0) return res.status(400).json({ message: "Discount price must be a non-negative number." });
    }
    if (body.isFeatured !== undefined && typeof body.isFeatured !== "boolean") return res.status(400).json({ message: "isFeatured must be true or false." });
    if (Object.keys(set).length === 1 && body.discountPrice === undefined && body.isFeatured === undefined) return res.status(400).json({ message: "Provide at least one catalog update." });

    try {
        const filter = { _id: new ObjectId(productId) };
        const product = await sellerProducts.findOne(filter);
        if (!product) return res.status(404).json({ message: "Product not found." });
        if (body.discountPrice !== undefined) {
            const basePrice = Number(product.pricing?.price);
            if (body.discountPrice >= basePrice && body.discountPrice !== 0) return res.status(400).json({ message: "Discount price must be lower than the regular price." });
            set["pricing.discountPrice"] = body.discountPrice;
        }
        if (body.isFeatured === true && product.status !== "active") return res.status(409).json({ message: "Only approved active products can be featured." });
        if (body.isFeatured !== undefined) {
            set.isFeatured = body.isFeatured;
            if (body.isFeatured) set.featuredAt = new Date();
        }
        const update = { $set: set };
        if (body.isFeatured === false) update.$unset = { featuredAt: "" };
        const result = await sellerProducts.findOneAndUpdate(filter, update, { returnDocument: "after" });
        if (!result) return res.status(404).json({ message: "Product not found." });
        return res.status(200).json({ message: "Catalog settings saved.", product: { ...result, _id: String(result._id) } });
    } catch (err) {
        console.error("Failed to update catalog settings:", err);
        return res.status(500).json({ message: "Failed to update catalog settings." });
    }
});

app.get("/admin/sellers", requireAdminId, async (_req, res) => {
    try {
        const sellerAccounts = await users.find(
            { role: "seller" },
            { projection: { id: 1, name: 1, email: 1, phone: 1, image: 1, sellerStatus: 1, createdAt: 1 } },
        ).sort({ createdAt: -1 }).toArray();
        const sellerIds = sellerAccounts.map((seller) => String(seller.id ?? seller._id));
        const products = sellerIds.length ? await sellerProducts.find({ sellerId: { $in: sellerIds } }).toArray() : [];
        const productStats = new Map(sellerIds.map((id) => [id, { totalProducts: 0, activeProducts: 0, pendingProducts: 0, suspendedProducts: 0, rejectedProducts: 0, productIds: [], lastActivityAt: null }]));
        for (const product of products) {
            const stats = productStats.get(String(product.sellerId));
            if (!stats) continue;
            stats.totalProducts += 1;
            stats.productIds.push(String(product._id));
            if (product.status === "active") stats.activeProducts += 1;
            else if (product.status === "pending") stats.pendingProducts += 1;
            else if (product.status === "suspended") stats.suspendedProducts += 1;
            else if (product.status === "rejected") stats.rejectedProducts += 1;
            if (product.createdAt && (!stats.lastActivityAt || new Date(product.createdAt) > new Date(stats.lastActivityAt))) stats.lastActivityAt = product.createdAt;
        }
        const allProductIds = [...productStats.values()].flatMap((stats) => stats.productIds);
        const orders = allProductIds.length ? await customerOrders.find(
            { "items.productId": { $in: allProductIds } },
            { projection: { items: 1, status: 1, createdAt: 1 } },
        ).toArray() : [];
        const orderStats = new Map(sellerIds.map((id) => [id, { orderCount: 0, salesTotal: 0, lastActivityAt: productStats.get(id)?.lastActivityAt ?? null }]));
        const sellerForProduct = new Map(products.map((product) => [String(product._id), String(product.sellerId)]));
        for (const order of orders) {
            if (["cancelled", "rejected"].includes(String(order.status ?? "").toLowerCase())) continue;
            const perSeller = new Map();
            for (const item of Array.isArray(order.items) ? order.items : []) {
                const sellerId = sellerForProduct.get(String(item.productId));
                if (!sellerId) continue;
                perSeller.set(sellerId, (perSeller.get(sellerId) ?? 0) + Number(item.unitPrice ?? 0) * Number(item.quantity ?? 1));
            }
            for (const [sellerId, total] of perSeller) {
                const stats = orderStats.get(sellerId);
                if (!stats) continue;
                stats.orderCount += 1;
                stats.salesTotal += total;
                if (order.createdAt && (!stats.lastActivityAt || new Date(order.createdAt) > new Date(stats.lastActivityAt))) stats.lastActivityAt = order.createdAt;
            }
        }
        const result = sellerAccounts.map((seller) => {
            const id = String(seller.id ?? seller._id);
            return {
                id,
                name: String(seller.name ?? ""),
                email: String(seller.email ?? ""),
                phone: String(seller.phone ?? ""),
                image: typeof seller.image === "string" ? seller.image : "",
                status: seller.sellerStatus === "suspended" ? "suspended" : "active",
                createdAt: seller.createdAt ?? null,
                ...(() => {
                    const stats = productStats.get(id);
                    return stats ? {
                        totalProducts: stats.totalProducts,
                        activeProducts: stats.activeProducts,
                        pendingProducts: stats.pendingProducts,
                        suspendedProducts: stats.suspendedProducts,
                        rejectedProducts: stats.rejectedProducts,
                    } : { totalProducts: 0, activeProducts: 0, pendingProducts: 0, suspendedProducts: 0, rejectedProducts: 0 };
                })(),
                ...(orderStats.get(id) ?? { orderCount: 0, salesTotal: 0, lastActivityAt: null }),
            };
        });
        return res.status(200).json({ sellers: result });
    } catch (err) {
        console.error("Failed to fetch seller management data:", err);
        return res.status(500).json({ message: "Failed to load seller management data." });
    }
});

app.patch("/admin/sellers/:sellerId/status", requireAdminId, async (req, res) => {
    const sellerId = req.params.sellerId?.trim();
    const status = typeof req.body?.status === "string" ? req.body.status.trim() : "";
    if (!sellerId) return res.status(400).json({ message: "A valid sellerId is required." });
    if (!["active", "suspended"].includes(status)) return res.status(400).json({ message: "Status must be active or suspended." });
    try {
        const filter = { ...profileUserFilter(sellerId), role: "seller" };
        const seller = await users.findOne(filter);
        if (!seller) return res.status(404).json({ message: "Seller not found." });
        const id = String(seller.id ?? seller._id);
        const now = new Date();
        await users.updateOne(filter, { $set: { sellerStatus: status, updatedAt: now } });
        if (status === "suspended") {
            await Promise.all([
                sellerProducts.updateMany({ sellerId: id, status: "active" }, { $set: { status: "suspended", reviewReason: "Seller account suspended by an administrator.", updatedAt: now } }),
                authSessions.deleteMany({ userId: id }),
            ]);
        }
        return res.status(200).json({ message: status === "suspended" ? "Seller suspended. Active listings are hidden pending review." : "Seller account reactivated. Suspended listings remain hidden until reviewed.", seller: { id, status } });
    } catch (err) {
        console.error("Failed to change seller status:", err);
        return res.status(500).json({ message: "Failed to update seller status." });
    }
});

app.get("/admin/reviews", requireAdminId, async (_req, res) => {
    try {
        const reviews = await productReviews.find({}).sort({ updatedAt: -1 }).toArray();
        const productIds = [...new Set(reviews.map((review) => String(review.productId)))];
        const products = productIds.length ? await sellerProducts.find({ _id: { $in: productIds.filter(ObjectId.isValid).map((id) => new ObjectId(id)) } }, { projection: { name: 1, sellerId: 1, images: 1 } }).toArray() : [];
        const productMap = new Map(products.map((product) => [String(product._id), product]));
        return res.status(200).json({ reviews: reviews.map((review) => {
            const product = productMap.get(String(review.productId));
            return {
                _id: String(review._id),
                productId: String(review.productId),
                productName: String(product?.name ?? "Removed product"),
                sellerId: String(product?.sellerId ?? ""),
                productThumbnail: typeof product?.images?.thumbnail === "string" ? product.images.thumbnail : "",
                customerName: String(review.customerName ?? "Customer"),
                customerId: String(review.customerId ?? ""),
                rating: Number(review.rating) || 0,
                comment: String(review.comment ?? ""),
                isHidden: review.isHidden === true,
                createdAt: review.createdAt ?? review.updatedAt ?? null,
                updatedAt: review.updatedAt ?? null,
            };
        }) });
    } catch (err) {
        console.error("Failed to fetch reviews for moderation:", err);
        return res.status(500).json({ message: "Failed to load reviews." });
    }
});

app.patch("/admin/reviews/:reviewId/moderation", requireAdminId, async (req, res) => {
    const { reviewId } = req.params;
    const isHidden = req.body?.isHidden;
    if (!ObjectId.isValid(reviewId)) return res.status(400).json({ message: "A valid reviewId is required." });
    if (typeof isHidden !== "boolean") return res.status(400).json({ message: "isHidden must be true or false." });
    try {
        const result = await productReviews.updateOne(
            { _id: new ObjectId(reviewId) },
            { $set: { isHidden, moderatedBy: req.adminId, moderatedAt: new Date() } },
        );
        if (!result.matchedCount) return res.status(404).json({ message: "Review not found." });
        return res.status(200).json({ message: isHidden ? "Review hidden." : "Review restored." });
    } catch (err) {
        console.error("Failed to moderate review:", err);
        return res.status(500).json({ message: "Failed to update review." });
    }
});

app.delete("/admin/reviews/:reviewId", requireAdminId, async (req, res) => {
    if (!ObjectId.isValid(req.params.reviewId)) return res.status(400).json({ message: "A valid reviewId is required." });
    try {
        const result = await productReviews.deleteOne({ _id: new ObjectId(req.params.reviewId) });
        if (!result.deletedCount) return res.status(404).json({ message: "Review not found." });
        return res.status(200).json({ message: "Review permanently removed." });
    } catch (err) {
        console.error("Failed to remove review:", err);
        return res.status(500).json({ message: "Failed to remove review." });
    }
});

app.get("/admin/analytics", requireAdminId, async (req, res) => {
    const fromValue = typeof req.query.from === "string" ? req.query.from : "";
    const toValue = typeof req.query.to === "string" ? req.query.to : "";
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(fromValue) || !datePattern.test(toValue)) return res.status(400).json({ message: "Choose a valid start and end date." });
    const startDate = new Date(`${fromValue}T00:00:00.000Z`);
    const endDate = new Date(`${toValue}T00:00:00.000Z`);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate.toISOString().slice(0, 10) !== fromValue || endDate.toISOString().slice(0, 10) !== toValue || endDate < startDate) {
        return res.status(400).json({ message: "Choose a valid date range." });
    }
    const dayCount = Math.floor((endDate.getTime() - startDate.getTime()) / 86400000) + 1;
    if (dayCount > 366) return res.status(400).json({ message: "Date range cannot exceed 366 days." });
    const exclusiveEnd = new Date(endDate.getTime() + 86400000);
    const rangeFilter = (field) => ({ $or: [
        { [field]: { $gte: startDate, $lt: exclusiveEnd } },
        { [field]: { $gte: fromValue, $lt: exclusiveEnd.toISOString().slice(0, 10) } },
    ] });

    try {
        const [orders, newCustomers, newSellers] = await Promise.all([
            customerOrders.find(rangeFilter("createdAt"), { projection: { totalAmount: 1, status: 1, createdAt: 1 } }).toArray(),
            users.find({ role: "customer", ...rangeFilter("createdAt") }, { projection: { createdAt: 1 } }).toArray(),
            users.find({ role: "seller", ...rangeFilter("createdAt") }, { projection: { createdAt: 1 } }).toArray(),
        ]);
        const daily = Array.from({ length: dayCount }, (_, index) => {
            const date = new Date(startDate.getTime() + index * 86400000).toISOString().slice(0, 10);
            return { date, sales: 0, orders: 0, customers: 0, sellers: 0 };
        });
        const dailyByDate = new Map(daily.map((item) => [item.date, item]));
        const dayFor = (value) => {
            const date = value instanceof Date ? value : new Date(value);
            return Number.isNaN(date.getTime()) ? null : dailyByDate.get(date.toISOString().slice(0, 10)) ?? null;
        };
        for (const order of orders) {
            const day = dayFor(order.createdAt);
            if (!day) continue;
            day.orders += 1;
            if (!["cancelled", "rejected"].includes(String(order.status ?? "").toLowerCase())) day.sales += Number(order.totalAmount) || 0;
        }
        for (const customer of newCustomers) {
            const day = dayFor(customer.createdAt);
            if (day) day.customers += 1;
        }
        for (const seller of newSellers) {
            const day = dayFor(seller.createdAt);
            if (day) day.sellers += 1;
        }
        return res.status(200).json({
            from: fromValue,
            to: toValue,
            totals: {
                sales: daily.reduce((sum, item) => sum + item.sales, 0),
                orders: daily.reduce((sum, item) => sum + item.orders, 0),
                customers: daily.reduce((sum, item) => sum + item.customers, 0),
                sellers: daily.reduce((sum, item) => sum + item.sellers, 0),
            },
            daily,
        });
    } catch (err) {
        console.error("Failed to fetch platform analytics:", err);
        return res.status(500).json({ message: "Failed to load platform analytics." });
    }
});

app.get("/admin/users", requireAdminId, async (_req, res) => {
    try {
        const accountUsers = await users.find({}).sort({ createdAt: -1 }).toArray();
        return res.status(200).json({ users: accountUsers.map((user) => ({
            id: String(user.id ?? user._id),
            name: String(user.name ?? ""),
            email: String(user.email ?? ""),
            phone: String(user.phone ?? ""),
            image: typeof user.image === "string" ? user.image : "",
            role: String(user.role ?? "customer"),
            emailVerified: user.emailVerified === true,
            createdAt: user.createdAt ?? null,
        })) });
    } catch (err) {
        console.error("Failed to fetch admin users:", err);
        return res.status(500).json({ message: "Failed to load users." });
    }
});

app.get("/admin/activity", requireAdminId, async (_req, res) => {
    try {
        const events = await adminActivityLogs.find({}).sort({ createdAt: -1 }).limit(250).toArray();
        return res.status(200).json({ events: events.map((event) => ({ ...event, _id: String(event._id) })) });
    } catch (err) {
        console.error("Failed to fetch admin activity:", err);
        return res.status(500).json({ message: "Failed to load admin activity." });
    }
});

app.get("/admin/payout-requests", requireAdminId, async (_req, res) => {
    try {
        const requests = await sellerPayoutRequests.find({}).sort({ createdAt: -1 }).limit(200).toArray();
        const sellerIds = [...new Set(requests.map((request) => String(request.sellerId ?? "" )).filter(Boolean))];
        const sellers = await Promise.all(sellerIds.map(async (sellerId) => [sellerId, await users.findOne(profileUserFilter(sellerId), { projection: { name: 1, email: 1 } })]));
        const sellerById = new Map(sellers);
        return res.status(200).json({ requests: requests.map((request) => {
            const seller = sellerById.get(String(request.sellerId));
            return {
                ...request,
                _id: String(request._id),
                amount: Number(request.amount) || 0,
                status: String(request.status ?? "pending"),
                seller: { id: String(request.sellerId ?? ""), name: String(seller?.name ?? "Removed seller"), email: String(seller?.email ?? "") },
            };
        }) });
    } catch (err) {
        console.error("Failed to fetch payout requests:", err);
        return res.status(500).json({ message: "Failed to load payout requests." });
    }
});

app.patch("/admin/payout-requests/:requestId", requireAdminId, async (req, res) => {
    const { requestId } = req.params;
    const status = typeof req.body?.status === "string" ? req.body.status.trim() : "";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!ObjectId.isValid(requestId)) return res.status(400).json({ message: "A valid payout request ID is required." });
    if (!["processing", "paid", "rejected"].includes(status)) return res.status(400).json({ message: "Status must be processing, paid, or rejected." });
    if (status === "rejected" && (reason.length < 5 || reason.length > 300)) return res.status(400).json({ message: "Add a rejection reason between 5 and 300 characters." });
    try {
        const filter = { _id: new ObjectId(requestId), status: { $in: ["pending", "processing"] } };
        const existing = await sellerPayoutRequests.findOne(filter);
        if (!existing) return res.status(404).json({ message: "Pending payout request not found." });
        const now = new Date();
        const result = await sellerPayoutRequests.findOneAndUpdate(filter, {
            $set: { status, updatedAt: now, reviewedBy: req.adminId, ...(status === "rejected" ? { reviewReason: reason } : {}) },
        }, { returnDocument: "after" });
        if (!result) return res.status(409).json({ message: "This payout request was already updated." });
        await recordAdminActivity({
            adminId: req.adminId,
            action: "payout_status_updated",
            target: { id: requestId, name: `Payout request · ${String(existing.sellerId)}`, sellerId: String(existing.sellerId) },
            details: { fromStatus: String(existing.status), toStatus: status, amount: Number(existing.amount) || 0, ...(status === "rejected" ? { reason } : {}) },
        });
        return res.status(200).json({ message: "Payout request updated.", request: { ...result, _id: String(result._id) } });
    } catch (err) {
        console.error("Failed to update payout request:", err);
        return res.status(500).json({ message: "Failed to update payout request." });
    }
});

app.post("/admin/users", requireAdminId, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const image = typeof req.body?.image === "string" ? req.body.image.trim() : "";
    const role = typeof req.body?.role === "string" && req.body.role.trim() ? req.body.role.trim() : "customer";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (name.length < 2 || name.length > 100) return res.status(400).json({ message: "Name must be between 2 and 100 characters." });
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: "Enter a valid email address." });
    if (phone.length > 40) return res.status(400).json({ message: "Phone number must be 40 characters or less." });
    if (image.length > 2000 || (image && !/^https?:\/\//i.test(image))) return res.status(400).json({ message: "Profile image must be a valid HTTP or HTTPS URL." });
    if (!["customer", "seller", "admin"].includes(role)) return res.status(400).json({ message: "Role must be customer, seller, or admin." });
    if (password.length < 8 || password.length > 128) return res.status(400).json({ message: "Password must be between 8 and 128 characters." });

    const userId = new ObjectId().toHexString();
    const now = new Date();
    try {
        const existing = await users.findOne({ email }, { projection: { _id: 1 } });
        if (existing) return res.status(409).json({ message: "An account with this email already exists." });

        const hashedPassword = await hashAuthPassword(password);
        await users.insertOne({
            _id: userId,
            name,
            email,
            emailVerified: false,
            image,
            phone,
            role,
            createdAt: now,
            updatedAt: now,
        });
        try {
            await authAccounts.insertOne({
                _id: new ObjectId().toHexString(),
                accountId: userId,
                providerId: "credential",
                userId,
                password: hashedPassword,
                createdAt: now,
                updatedAt: now,
            });
        } catch (accountError) {
            await users.deleteOne({ _id: userId });
            throw accountError;
        }

        await recordAdminActivity({
            adminId: req.adminId,
            action: "user_created",
            target: { id: userId, name, email, role },
        });
        return res.status(201).json({ message: "User created.", user: {
            id: userId,
            name,
            email,
            phone,
            image,
            role,
            emailVerified: false,
            createdAt: now,
        } });
    } catch (err) {
        if (err?.code === 11000) return res.status(409).json({ message: "An account with this email already exists." });
        console.error("Failed to create user:", err);
        return res.status(500).json({ message: "Failed to create user." });
    }
});

app.patch("/admin/users/:userId", requireAdminId, async (req, res) => {
    const userId = req.params.userId?.trim();
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const image = typeof req.body?.image === "string" ? req.body.image.trim() : "";
    const role = typeof req.body?.role === "string" ? req.body.role.trim() : "";
    if (!userId) return res.status(400).json({ message: "A valid userId is required." });
    if (name.length < 2 || name.length > 100) return res.status(400).json({ message: "Name must be between 2 and 100 characters." });
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: "Enter a valid email address." });
    if (phone.length > 40) return res.status(400).json({ message: "Phone number must be 40 characters or less." });
    if (image.length > 2000) return res.status(400).json({ message: "Profile image URL must be 2000 characters or less." });
    if (!["customer", "seller", "admin"].includes(role)) return res.status(400).json({ message: "Role must be customer, seller, or admin." });

    try {
        const filter = profileUserFilter(userId);
        const existing = await users.findOne(filter);
        if (!existing) return res.status(404).json({ message: "User not found." });
        const existingId = String(existing.id ?? existing._id);
        const duplicateEmail = await users.findOne({ email });
        if (duplicateEmail && String(duplicateEmail.id ?? duplicateEmail._id) !== existingId) {
            return res.status(409).json({ message: "That email address is already used by another account." });
        }
        if (existing.role === "admin" && role !== "admin" && await users.countDocuments({ role: "admin" }) <= 1) {
            return res.status(409).json({ message: "The last admin cannot be changed to another role." });
        }

        const emailChanged = existing.email !== email;
        await users.updateOne(filter, { $set: {
            name,
            email,
            phone,
            image,
            role,
            ...(emailChanged ? { emailVerified: false } : {}),
            updatedAt: new Date(),
        } });
        if (existing.role !== role) {
            await recordAdminActivity({
                adminId: req.adminId,
                action: "user_role_changed",
                target: { id: existingId, name, email },
                details: { fromRole: String(existing.role ?? "customer"), toRole: role },
            });
        }
        if (existing.role === "seller" && role !== "seller") {
            await sellerProducts.updateMany(
                { sellerId: existingId, status: "active" },
                { $set: { status: "suspended", reviewReason: "Seller role changed by an administrator.", updatedAt: new Date() } },
            );
        }
        if (existing.role !== role || emailChanged) await authSessions.deleteMany({ userId: existingId });
        const updated = await users.findOne(filter);
        if (!updated) return res.status(404).json({ message: "User not found." });
        return res.status(200).json({ message: "User updated.", user: {
            id: String(updated.id ?? updated._id),
            name: String(updated.name ?? ""),
            email: String(updated.email ?? ""),
            phone: String(updated.phone ?? ""),
            image: typeof updated.image === "string" ? updated.image : "",
            role: String(updated.role ?? "customer"),
            emailVerified: updated.emailVerified === true,
            createdAt: updated.createdAt ?? null,
        } });
    } catch (err) {
        console.error("Failed to update user:", err);
        return res.status(500).json({ message: "Failed to update user." });
    }
});

app.delete("/admin/users/:userId", requireAdminId, async (req, res) => {
    const userId = req.params.userId?.trim();
    if (!userId) return res.status(400).json({ message: "A valid userId is required." });
    if (userId === req.adminId) return res.status(400).json({ message: "You cannot remove the account you are signed in with." });

    try {
        const filter = profileUserFilter(userId);
        const target = await users.findOne(filter);
        if (!target) return res.status(404).json({ message: "User not found." });
        if (target.role === "admin" && await users.countDocuments({ role: "admin" }) <= 1) {
            return res.status(409).json({ message: "The last admin account cannot be removed." });
        }

        const targetId = String(target.id ?? target._id);
        if (target.role === "seller") {
            await sellerProducts.updateMany(
                { sellerId: targetId, status: "active" },
                { $set: { status: "suspended", reviewReason: "Seller account removed by an administrator.", updatedAt: new Date() } },
            );
        }
        await Promise.all([
            authSessions.deleteMany({ userId: targetId }),
            authAccounts.deleteMany({ userId: targetId }),
            customerAddresses.deleteMany({ customerId: targetId }),
            customerSavedItems.deleteMany({ userId: targetId }),
            productReviews.deleteMany({ customerId: targetId }),
        ]);
        const result = await users.deleteOne(filter);
        if (!result.deletedCount) return res.status(404).json({ message: "User not found." });
        await recordAdminActivity({
            adminId: req.adminId,
            action: "user_removed",
            target: { id: targetId, name: String(target.name ?? "Unnamed user"), email: String(target.email ?? ""), role: String(target.role ?? "customer") },
        });
        return res.status(200).json({ message: "User removed. Existing order records were kept for history." });
    } catch (err) {
        console.error("Failed to remove user:", err);
        return res.status(500).json({ message: "Failed to remove user." });
    }
});

app.get("/seller-products/:sellerId", async (req, res) => {
    const sellerId = req.params.sellerId?.trim();

    if (!sellerId) {
        return res.status(400).json({ message: "sellerId is required." });
    }

    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const products = await sellerProducts
            .find({ sellerId })
            .sort({ createdAt: -1 })
            .toArray();

        return res.status(200).json({ products });
    } catch (err) {
        console.error("Failed to fetch seller products:", err);
        return res.status(500).json({ message: "Failed to fetch seller products." });
    }
});

app.delete("/seller-products/:productId", async (req, res) => {
    const productId = req.params.productId;
    const sellerId = typeof req.query.sellerId === "string" ? req.query.sellerId.trim() : "";

    if (!ObjectId.isValid(productId)) {
        return res.status(400).json({ message: "A valid productId is required." });
    }

    if (!sellerId) {
        return res.status(400).json({ message: "sellerId is required." });
    }

    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const result = await sellerProducts.deleteOne({
            _id: new ObjectId(productId),
            sellerId,
        });

        if (!result.deletedCount) {
            return res.status(404).json({ message: "Product not found." });
        }

        return res.status(200).json({ message: "Seller product deleted successfully." });
    } catch (err) {
        console.error("Failed to delete seller product:", err);
        return res.status(500).json({ message: "Failed to delete seller product." });
    }
});

app.patch("/seller-products/:productId", async (req, res) => {
    const productId = req.params.productId;
    const { sellerId } = req.body ?? {};

    if (!ObjectId.isValid(productId)) {
        return res.status(400).json({ message: "A valid productId is required." });
    }

    if (typeof sellerId !== "string" || !sellerId.trim()) {
        return res.status(400).json({ message: "sellerId is required." });
    }

    const updates = {};
    if (typeof req.body?.name === "string") updates.name = req.body.name.trim();
    if (typeof req.body?.description === "string") updates.description = req.body.description.trim();
    if (req.body?.pricing && typeof req.body.pricing === "object" && !Array.isArray(req.body.pricing)) updates.pricing = req.body.pricing;
    if (!Object.keys(updates).length) {
        return res.status(400).json({ message: "Provide at least one product field to update." });
    }

    try {
        if (!await isActiveSeller(sellerId.trim())) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const existing = await sellerProducts.findOne({ _id: new ObjectId(productId), sellerId: sellerId.trim() });
        if (!existing) return res.status(404).json({ message: "Product not found." });
        const setUpdates = { ...updates, updatedAt: new Date() };
        if (existing.status === "rejected") {
            setUpdates.status = "pending";
            setUpdates.reviewReason = "";
            setUpdates.reviewedBy = "";
            setUpdates.reviewedAt = null;
        }
        const result = await sellerProducts.findOneAndUpdate(
            { _id: new ObjectId(productId), sellerId: sellerId.trim() },
            { $set: setUpdates },
            { returnDocument: "after" },
        );

        if (!result) {
            return res.status(404).json({ message: "Product not found." });
        }

        return res.status(200).json({ product: result });
    } catch (err) {
        console.error("Failed to update seller product:", err);
        return res.status(500).json({ message: "Failed to update seller product." });
    }
});

// Customer saved items
app.get("/customer-saved-items", requireCustomerId, async (req, res) => {
    try {
        const items = await customerSavedItems.find({ userId: req.customerId }).sort({ updatedAt: -1 }).toArray();
        return res.status(200).json({ items: items.map((item) => ({ ...item, _id: String(item._id) })) });
    } catch (err) {
        console.error("Failed to fetch customer saved items:", err);
        return res.status(500).json({ message: "Failed to load saved items." });
    }
});

app.post("/customer-saved-items", requireCustomerId, async (req, res) => {
    const body = req.body ?? {};
    const productId = typeof body.productId === "string" ? body.productId.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const brand = typeof body.brand === "string" ? body.brand.trim() : "";
    const sku = typeof body.sku === "string" ? body.sku.trim() : "";
    const thumbnail = typeof body.thumbnail === "string" ? body.thumbnail.trim() : "";
    const size = typeof body.size === "string" ? body.size.trim() : "";
    const color = typeof body.color === "string" ? body.color.trim() : "";
    const unitPrice = Number(body.unitPrice);
    const quantity = Number(body.quantity);
    if (!productId || !name) return res.status(400).json({ message: "productId and name are required." });
    if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ message: "Valid unitPrice is required." });
    if (!Number.isInteger(quantity) || quantity < 1) return res.status(400).json({ message: "Quantity must be at least 1." });

    try {
        const now = new Date();
        const item = await customerSavedItems.findOneAndUpdate(
            { userId: req.customerId, productId, size, color },
            {
                $set: { name, brand, sku, thumbnail, unitPrice, quantity, updatedAt: now },
                $setOnInsert: { userId: req.customerId, productId, size, color, createdAt: now },
            },
            { upsert: true, returnDocument: "after" },
        );
        if (!item) return res.status(500).json({ message: "Could not save item." });
        return res.status(201).json({ message: "Item saved for order.", item: { ...item, _id: String(item._id) } });
    } catch (err) {
        console.error("Failed to save customer item:", err);
        return res.status(500).json({ message: "Failed to save item." });
    }
});

app.delete("/customer-saved-items/:itemId", requireCustomerId, async (req, res) => {
    if (!ObjectId.isValid(req.params.itemId)) return res.status(400).json({ message: "A valid itemId is required." });
    try {
        const result = await customerSavedItems.deleteOne({ _id: new ObjectId(req.params.itemId), userId: req.customerId });
        if (!result.deletedCount) return res.status(404).json({ message: "Saved item not found." });
        return res.status(200).json({ message: "Saved item removed." });
    } catch (err) {
        console.error("Failed to remove saved item:", err);
        return res.status(500).json({ message: "Failed to remove saved item." });
    }
});

// Seller store profile settings
app.get("/api/seller/settings", requireActiveSeller, async (req, res) => {
    try {
        const [settings, seller] = await Promise.all([
            sellerStoreSettings.findOne({ _id: req.sellerId }),
            users.findOne(profileUserFilter(req.sellerId), { projection: { name: 1, email: 1 } }),
        ]);
        return res.status(200).json({ settings: {
            storeName: String(settings?.storeName ?? seller?.name ?? ""),
            contactEmail: String(settings?.contactEmail ?? seller?.email ?? ""),
            description: String(settings?.description ?? ""),
            updatedAt: settings?.updatedAt ?? null,
        } });
    } catch (err) {
        console.error("Failed to load seller store settings:", err);
        return res.status(500).json({ message: "Failed to load store settings." });
    }
});

app.put("/api/seller/settings", requireActiveSeller, async (req, res) => {
    const storeName = typeof req.body?.storeName === "string" ? req.body.storeName.trim() : "";
    const contactEmail = typeof req.body?.contactEmail === "string" ? req.body.contactEmail.trim().toLowerCase() : "";
    const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
    if (storeName.length < 2 || storeName.length > 100) return res.status(400).json({ message: "Store name must be between 2 and 100 characters." });
    if (contactEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return res.status(400).json({ message: "Enter a valid contact email." });
    if (description.length > 1000) return res.status(400).json({ message: "Store description must be 1000 characters or less." });
    try {
        const now = new Date();
        await sellerStoreSettings.updateOne(
            { _id: req.sellerId },
            { $set: { sellerId: req.sellerId, storeName, contactEmail, description, updatedAt: now }, $setOnInsert: { createdAt: now } },
            { upsert: true },
        );
        return res.status(200).json({ message: "Store settings saved.", settings: { storeName, contactEmail, description, updatedAt: now } });
    } catch (err) {
        console.error("Failed to save seller store settings:", err);
        return res.status(500).json({ message: "Failed to save store settings." });
    }
});

// Seller payout requests are recorded for manual processing; no transfer is sent automatically.
app.get("/api/seller/payouts", requireActiveSeller, async (req, res) => {
    try {
        const summary = await getSellerPayoutSummary(req.sellerId);
        return res.status(200).json(summary);
    } catch (err) {
        console.error("Failed to load seller payouts:", err);
        return res.status(500).json({ message: "Failed to load payout information." });
    }
});

app.post("/api/seller/payouts/requests", requireActiveSeller, async (req, res) => {
    try {
        const existingPending = await sellerPayoutRequests.findOne({ sellerId: req.sellerId, status: "pending" }, { projection: { _id: 1 } });
        if (existingPending) return res.status(409).json({ message: "You already have a payout request awaiting review." });
        const summary = await getSellerPayoutSummary(req.sellerId);
        if (summary.available < 1) return res.status(409).json({ message: "There is no delivered order balance available to request." });
        const now = new Date();
        const request = { sellerId: req.sellerId, amount: summary.available, status: "pending", createdAt: now, updatedAt: now };
        const result = await sellerPayoutRequests.insertOne(request);
        return res.status(201).json({ message: "Payout request submitted for review.", request: { ...request, _id: String(result.insertedId) } });
    } catch (err) {
        console.error("Failed to create seller payout request:", err);
        return res.status(500).json({ message: "Failed to submit payout request." });
    }
});

// Seller order management
app.get("/api/seller/orders", async (req, res) => {
    const sellerId = req.get("x-seller-id")?.trim();
    if (!sellerId) return res.status(401).json({ message: "Seller ID required." });
    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const sellerItems = await sellerProducts.find({ sellerId }, { projection: { _id: 1 } }).toArray();
        const productIds = sellerItems.map(({ _id }) => String(_id));
        if (!productIds.length) return res.status(200).json({ orders: [] });
        const rawOrders = await customerOrders.find({ "items.productId": { $in: productIds } }).sort({ createdAt: -1 }).toArray();
        const orders = rawOrders.flatMap((order) => {
            const items = Array.isArray(order.items) ? order.items.filter((item) => productIds.includes(String(item.productId))) : [];
            if (!items.length) return [];
            return [{
                _id: String(order._id),
                customerName: String(order.customerName ?? order.shippingAddress?.fullName ?? "Customer"),
                customerEmail: String(order.customerEmail ?? ""),
                items,
                totalAmount: items.reduce((sum, item) => sum + Number(item.unitPrice ?? 0) * Number(item.quantity ?? 1), 0),
                status: String(order.status ?? "pending"),
                trackingUrl: typeof order.trackingUrl === "string" ? order.trackingUrl : "",
                returnRequest: order.returnRequest ?? null,
                createdAt: order.createdAt,
                paymentMethod: String(order.paymentMethod ?? ""),
                shippingAddress: order.shippingAddress ?? null,
            }];
        });
        return res.status(200).json({ orders });
    } catch (err) {
        console.error("Failed to fetch seller orders:", err);
        return res.status(500).json({ message: "Failed to load seller orders." });
    }
});

app.get("/api/seller/reviews", async (req, res) => {
    const sellerId = req.get("x-seller-id")?.trim();
    if (!sellerId) return res.status(401).json({ message: "Seller ID required." });
    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const products = await sellerProducts.find({ sellerId }, { projection: { _id: 1, name: 1, images: 1 } }).toArray();
        if (!products.length) return res.status(200).json({ reviews: [], reviewCount: 0, averageRating: 0 });
        const productIds = products.map((product) => String(product._id));
        const productById = new Map(products.map((product) => [String(product._id), product]));
        const reviews = await productReviews.find({ productId: { $in: productIds }, isHidden: { $ne: true } }).sort({ updatedAt: -1 }).toArray();
        const safeReviews = reviews.map((review) => {
            const product = productById.get(String(review.productId));
            return {
                _id: String(review._id),
                productId: String(review.productId),
                productName: String(product?.name ?? "Product"),
                productThumbnail: typeof product?.images?.thumbnail === "string" ? product.images.thumbnail : "",
                customerName: String(review.customerName ?? "Customer"),
                rating: Number(review.rating) || 0,
                comment: String(review.comment ?? ""),
                createdAt: review.createdAt ?? review.updatedAt ?? null,
                updatedAt: review.updatedAt ?? null,
            };
        });
        const averageRating = safeReviews.length ? safeReviews.reduce((sum, review) => sum + review.rating, 0) / safeReviews.length : 0;
        return res.status(200).json({ reviews: safeReviews, reviewCount: safeReviews.length, averageRating });
    } catch (err) {
        console.error("Failed to fetch seller reviews:", err);
        return res.status(500).json({ message: "Failed to load seller reviews." });
    }
});

app.patch("/api/seller/orders", async (req, res) => {
    const sellerId = req.get("x-seller-id")?.trim();
    if (!sellerId) return res.status(401).json({ message: "Seller ID required." });
    const { orderId, status, trackingUrl, returnStatus } = req.body ?? {};
    if (typeof orderId !== "string" || !ObjectId.isValid(orderId)) return res.status(400).json({ message: "A valid orderId is required." });
    if (status !== undefined && !["confirmed", "rejected", "delivered"].includes(status)) return res.status(400).json({ message: "Status must be confirmed, rejected, or delivered." });
    if (returnStatus !== undefined && !["approved", "rejected", "refunded"].includes(returnStatus)) return res.status(400).json({ message: "Return status must be approved, rejected, or refunded." });
    if (status === undefined && trackingUrl === undefined && returnStatus === undefined) return res.status(400).json({ message: "Provide an order update." });

    let normalizedTrackingUrl;
    if (trackingUrl !== undefined) {
        if (typeof trackingUrl !== "string") return res.status(400).json({ message: "Tracking link must be a URL." });
        const value = trackingUrl.trim();
        if (value) {
            try {
                const url = new URL(value);
                if (!["http:", "https:"].includes(url.protocol)) throw new Error("Unsupported protocol");
                normalizedTrackingUrl = url.toString();
            } catch {
                return res.status(400).json({ message: "Enter a valid tracking URL starting with http:// or https://." });
            }
        } else normalizedTrackingUrl = null;
    }

    try {
        if (!await isActiveSeller(sellerId)) return res.status(403).json({ message: "This seller account is suspended or unavailable." });
        const sellerItems = await sellerProducts.find({ sellerId }, { projection: { _id: 1 } }).toArray();
        const productIds = sellerItems.map(({ _id }) => String(_id));
        if (!productIds.length) return res.status(404).json({ message: "No products found for this seller." });
        const allowedCurrentStatuses = status === "delivered" ? ["confirmed"] : status ? ["pending", "new"] : null;
        const filter = {
            _id: new ObjectId(orderId),
            status: allowedCurrentStatuses ? { $in: allowedCurrentStatuses } : { $ne: "rejected" },
            "items.productId": { $in: productIds },
        };
        const setFields = { updatedAt: new Date() };
        if (status !== undefined) setFields.status = status;
        if (returnStatus !== undefined) {
            setFields["returnRequest.status"] = returnStatus;
            setFields["returnRequest.updatedAt"] = new Date();
        }
        if (typeof normalizedTrackingUrl === "string") setFields.trackingUrl = normalizedTrackingUrl;
        const allowedReturnStatus = returnStatus === "refunded" ? "approved" : "requested";
        const filterWithReturn = returnStatus === undefined ? filter : { ...filter, "returnRequest.status": allowedReturnStatus };
        const update = { $set: setFields };
        if (normalizedTrackingUrl === null) update.$unset = { trackingUrl: "" };
        const result = await customerOrders.updateOne(filterWithReturn, update);
        if (!result.matchedCount) {
            const exists = await customerOrders.findOne({ _id: new ObjectId(orderId), "items.productId": { $in: productIds } });
            return res.status(exists ? 409 : 404).json({ message: exists ? "This order has already been processed." : "Order not found for your products." });
        }
        return res.status(200).json({ message: returnStatus ? "Return request updated." : status === undefined ? "Tracking link saved." : "Order updated.", status, returnStatus, trackingUrl: normalizedTrackingUrl ?? null });
    } catch (err) {
        console.error("Failed to update seller order:", err);
        return res.status(500).json({ message: "Failed to update order status." });
    }
});

// GET /api/orders - Get all customer orders for the customer ID header
app.get("/api/orders", requireCustomerId, async (req, res) => {
    try {
        const orders = await customerOrders
            .find({ $or: [{ customerId: req.customerId }, { userId: req.customerId }] })
            .sort({ createdAt: -1 })
            .toArray();

        return res.status(200).json({
            orders: orders.map((order) => ({
                ...order,
                _id: String(order._id),
                customerId: String(order.customerId ?? order.userId ?? ""),
            })),
        });
    } catch (err) {
        console.error("Failed to fetch orders:", err);
        return res.status(500).json({ message: "Failed to load orders." });
    }
});

// POST /api/orders - Create a new order
app.post("/api/orders", requireCustomerId, async (req, res) => {
    const body = req.body ?? {};
    const rawIds = Array.isArray(body.savedItemIds) ? body.savedItemIds : [];
    const savedItemIds = rawIds.filter((id) => typeof id === "string");
    if (!savedItemIds.length || savedItemIds.length !== rawIds.length || savedItemIds.some((id) => !ObjectId.isValid(id)) || new Set(savedItemIds).size !== savedItemIds.length) {
        return res.status(400).json({ message: "Select at least one saved item to order." });
    }

    const shippingAddress = body.shippingAddress;
    const paymentMethod = body.paymentMethod;

    if (!shippingAddress || typeof shippingAddress !== "object") {
        return res.status(400).json({ message: "Shipping address is required." });
    }

    const allowedPayments = new Set(["cod", "bkash", "nagad", "card"]);
    if (typeof paymentMethod !== "string" || !allowedPayments.has(paymentMethod.trim())) {
        return res.status(400).json({ message: "Please select a valid payment method." });
    }

    const requiredFields = ["fullName", "phone", "address", "city"];
    for (const field of requiredFields) {
        if (
            typeof shippingAddress[field] !== "string" ||
            !shippingAddress[field].trim()
        ) {
            return res.status(400).json({ message: `${field} is required.` });
        }
    }

    try {
        const selectedItems = await customerSavedItems.find({
            _id: { $in: savedItemIds.map((id) => new ObjectId(id)) },
            userId: req.customerId,
        }).toArray();
        if (selectedItems.length !== savedItemIds.length) {
            return res.status(404).json({ message: "No matching saved items found for your account." });
        }

        const orderItems = selectedItems.map((item) => ({
            productId: String(item.productId ?? ""),
            name: String(item.name ?? ""),
            brand: String(item.brand ?? ""),
            sku: String(item.sku ?? ""),
            thumbnail: String(item.thumbnail ?? ""),
            unitPrice: Number(item.unitPrice ?? 0),
            size: String(item.size ?? ""),
            color: String(item.color ?? ""),
            quantity: Number(item.quantity ?? 1),
        }));
        if (orderItems.some((item) => !Number.isFinite(item.unitPrice) || item.unitPrice < 0 || !Number.isInteger(item.quantity) || item.quantity < 1)) {
            return res.status(400).json({ message: "One or more selected items have invalid order details." });
        }

        const totalAmount = orderItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
        const now = new Date();
        const newOrder = {
            customerId: req.customerId,
            customerName: shippingAddress.fullName.trim(),
            customerEmail: typeof shippingAddress.email === "string" ? shippingAddress.email : "",
            items: orderItems,
            shippingAddress: {
                fullName: shippingAddress.fullName.trim(),
                phone: shippingAddress.phone.trim(),
                address: shippingAddress.address.trim(),
                city: shippingAddress.city.trim(),
                postalCode: typeof shippingAddress.postalCode === "string" ? shippingAddress.postalCode.trim() : "",
                note: typeof shippingAddress.note === "string" ? shippingAddress.note.trim() : "",
            },
            paymentMethod: paymentMethod.trim(),
            totalAmount,
            status: "pending",
            createdAt: now,
            updatedAt: now,
        };
        const result = await customerOrders.insertOne(newOrder);
        await customerSavedItems.deleteMany({ _id: { $in: selectedItems.map((item) => item._id) }, userId: req.customerId });
        return res.status(201).json({
            message: "Order placed successfully.",
            order: { ...newOrder, _id: String(result.insertedId) },
        });
    } catch (err) {
        console.error("Failed to place order:", err);
        return res.status(500).json({ message: "Failed to place order." });
    }
});

// Product reviews are public to read; only customers with a delivered order can write one.
app.get("/api/products/:productId/reviews", async (req, res) => {
    if (!ObjectId.isValid(req.params.productId)) return res.status(400).json({ message: "A valid productId is required." });
    try {
        const reviews = await productReviews.find({ productId: req.params.productId, isHidden: { $ne: true } }).sort({ updatedAt: -1 }).toArray();
        const averageRating = reviews.length ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : 0;
        return res.status(200).json({ reviews: reviews.map((review) => ({
            _id: String(review._id),
            customerId: String(review.customerId ?? ""),
            customerName: String(review.customerName ?? "Customer"),
            rating: Number(review.rating) || 0,
            comment: String(review.comment ?? ""),
            createdAt: review.createdAt ?? review.updatedAt ?? null,
            updatedAt: review.updatedAt ?? null,
        })), averageRating, reviewCount: reviews.length });
    } catch (err) {
        console.error("Failed to fetch product reviews:", err);
        return res.status(500).json({ message: "Failed to load product reviews." });
    }
});

app.post("/api/products/:productId/reviews", requireCustomerId, async (req, res) => {
    const { rating, comment } = req.body ?? {};
    if (!ObjectId.isValid(req.params.productId)) return res.status(400).json({ message: "A valid productId is required." });
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ message: "Rating must be between 1 and 5." });
    if (typeof comment !== "string" || comment.trim().length < 3 || comment.trim().length > 1500) return res.status(400).json({ message: "Review must be between 3 and 1500 characters." });
    try {
        const purchased = await customerOrders.findOne({ $or: [{ customerId: req.customerId }, { userId: req.customerId }], status: { $in: ["delivered", "completed"] }, "items.productId": req.params.productId });
        if (!purchased) return res.status(403).json({ message: "A delivered order is required to review this product." });
        const now = new Date();
        const review = { productId: req.params.productId, customerId: req.customerId, customerName: String(purchased.customerName ?? "Customer"), rating, comment: comment.trim(), updatedAt: now };
        await productReviews.updateOne({ productId: req.params.productId, customerId: req.customerId }, { $set: review, $setOnInsert: { createdAt: now } }, { upsert: true });
        const saved = await productReviews.findOne({ productId: req.params.productId, customerId: req.customerId });
        return res.status(200).json({ review: { ...saved, _id: String(saved._id) } });
    } catch (err) {
        console.error("Failed to save product review:", err);
        return res.status(500).json({ message: "Failed to save product review." });
    }
});

// PATCH /api/orders/:orderId - Cancel an order
app.patch("/api/orders/:orderId", requireCustomerId, async (req, res) => {
    const orderId = req.params.orderId;
    const body = req.body ?? {};
    const status = typeof body.status === "string" ? body.status.trim() : "";
    if (!ObjectId.isValid(orderId)) return res.status(400).json({ message: "A valid orderId is required." });
    if (body.action === "request-return") {
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (reason.length < 3 || reason.length > 300) return res.status(400).json({ message: "Please provide a reason (3–300 characters)." });
        try {
            const filter = { _id: new ObjectId(orderId), $or: [{ customerId: req.customerId }, { userId: req.customerId }], status: { $in: ["delivered", "completed"] }, returnRequest: { $exists: false } };
            const result = await customerOrders.updateOne(filter, { $set: { returnRequest: { status: "requested", reason, requestedAt: new Date(), updatedAt: new Date() }, updatedAt: new Date() } });
            if (!result.modifiedCount) return res.status(409).json({ message: "A return request is only available for delivered orders without an existing request." });
            return res.status(200).json({ message: "Return/refund request submitted." });
        } catch (err) {
            console.error("Failed to request return:", err);
            return res.status(500).json({ message: "Failed to submit return request." });
        }
    }

    if (status !== "cancelled") {
        return res.status(400).json({ message: "Only cancellation is supported." });
    }

    try {
        const order = await customerOrders.findOne({
            _id: new ObjectId(orderId),
            $or: [{ customerId: req.customerId }, { userId: req.customerId }],
        });

        if (!order) {
            return res.status(404).json({ message: "Order not found." });
        }

        const cancellableStatuses = ["pending", "processing"];
        if (!cancellableStatuses.includes(order.status)) {
            return res.status(400).json({
                message: `Orders with status "${order.status}" cannot be cancelled.`,
            });
        }

        const result = await customerOrders.updateOne(
            {
                _id: new ObjectId(orderId),
                $or: [{ customerId: req.customerId }, { userId: req.customerId }],
                status: { $in: cancellableStatuses },
            },
            { $set: { status: "cancelled", updatedAt: new Date() } },
        );

        if (!result.modifiedCount) {
            return res.status(400).json({ message: "Order could not be cancelled." });
        }

        return res.status(200).json({ message: "Order cancelled successfully." });
    } catch (err) {
        console.error("Failed to cancel order:", err);
        return res.status(500).json({ message: "Failed to cancel order." });
    }
});

// DELETE /api/orders/:orderId - Delete an order
app.delete("/api/orders/:orderId", requireCustomerId, async (req, res) => {
    const orderId = req.params.orderId;

    if (!ObjectId.isValid(orderId)) {
        return res.status(400).json({ message: "A valid orderId is required." });
    }

    try {
        const result = await customerOrders.deleteOne({
            _id: new ObjectId(orderId),
            $or: [{ customerId: req.customerId }, { userId: req.customerId }],
        });

        if (!result.deletedCount) {
            return res.status(404).json({ message: "Order not found." });
        }

        return res.status(200).json({ message: "Order deleted successfully." });
    } catch (err) {
        console.error("Failed to delete order:", err);
        return res.status(500).json({ message: "Failed to delete order." });
    }
});

app.use((err, _req, res, next) => {
    console.error("Unhandled backend request error:", err);
    if (res.headersSent) return next(err);
    return res.status(500).json({ message: "An unexpected backend error occurred." });
});

export default app;

if (process.env.VERCEL !== "1") {
    app.listen(port, () => {
        console.log(`FrostFit backend listening on port ${port}`);
    });
}
