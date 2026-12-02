using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.Persistence;

namespace Aegis.Studio.Web.Operations;

public static class DemoBookingCatalog
{
    public static void Seed(StudioDatabase database)
    {
        var store = new StudioPublicBookingCatalogStore(database);
        store.EnsureSchema();

        var family = DemoImage(store, "family-portrait", "family-portrait", "Family sitting together for a portrait");
        var wedding = DemoImage(store, "wedding-coverage", "wedding-hero", "Wedding couple standing together outdoors");
        var weddingSample = DemoImage(store, "wedding-coverage", "client-portrait", "Bride holding a bouquet by a window");
        store.Save([
            Session("passport-photo", "Passport Photos", "Professional passport photographs with quick studio turnaround.", "ID Services", 20, 250000, 250000, ["BK", "BE"]),
            Session("visa-photo", "Visa Photos", "Visa and immigration photographs prepared to the required dimensions.", "ID Services", 25, 350000, 350000, ["BK", "BE"]),
            Session("business-portrait", "Business Portrait", "A polished individual portrait for business cards, profiles and company websites.", "Portraits", 45, 750000, 250000, ["BK", "BE"]) with
            {
                Promotion = new BookingPromotion("Professional Headshots", "Refresh your profile with a studio portrait and guidance on posing and expression.",
                    Inclusions: ["45-minute studio session", "Two retouched digital headshots", "High-resolution and web-ready files"], PriceMinor: 650000, DisplayOrder: 30)
            },
            Session("executive-portrait", "Executive Portrait", "Guided executive portrait session with a choice of studio looks.", "Portraits", 60, 1250000, 500000, ["BK", "BE"]),
            Session("family-portrait", "Family Portrait", "A relaxed family portrait session for groups and generations.", "Portraits", 75, 1800000, 600000, ["BK", "BE"]) with
            {
                Promotion = new BookingPromotion("Christmas Family Portraits", "Gather the family for holiday photographs you can share as cards, prints or gifts.",
                    Inclusions: ["Up to six family members", "Five retouched digital portraits", "One 8×10 print"], PriceMinor: 1500000, DisplayOrder: 10, Featured: true, Image: family)
            },
            Session("graduation-portrait", "Graduation Portrait", "Graduation portraits for individuals, groups and formal announcements.", "Graduations", 45, 650000, 250000, ["BK", "BE"]) with
            {
                Promotion = new BookingPromotion("Graduation Photography", "Mark your achievement with cap-and-gown portraits and time for individual and family photographs.",
                    Inclusions: ["Cap-and-gown portraits", "Two studio backgrounds", "Three retouched digital photographs"], PriceMinor: 580000, DisplayOrder: 20)
            },
            Session("special-event-coverage", "Special Event Coverage", "On-location photography for birthdays, corporate events and celebrations.", "Events", 180, 4500000, 1500000, ["BK", "BE"], 2),
            Session("birthday-portrait", "Birthday Portraits", "Studio portrait session for a birthday celebration.", "Portraits", 60, 1100000, 350000, ["BK", "BE"]) with
            {
                Promotion = new BookingPromotion("Birthday Portraits", "Celebrate a milestone with a portrait session built around your birthday theme.",
                    Inclusions: ["One outfit change", "Four retouched digital portraits"], PriceMinor: 950000, DisplayOrder: 40)
            },
            Session("wedding-coverage", "Wedding Coverage", "Wedding photography coverage with preparation, ceremony and reception options.", "Weddings", 420, 12500000, 3000000, ["BK", "BE"], 2) with
            {
                Promotion = new BookingPromotion("Wedding Photography", "Tell the story of your wedding day, from the first preparations through the reception.",
                    Inclusions: ["Up to seven hours of coverage", "Two photographers", "Edited high-resolution collection"], PriceMinor: 11000000, DisplayOrder: 50, Featured: true, Image: wedding, Samples: [weddingSample])
            },
            Session("photo-restoration-consultation", "Photo Restoration Consultation", "Bring a damaged photograph for assessment and restoration planning.", "Digital Imaging", 30, 500000, 500000, ["BK", "BE"])
        ]);

        var hours = new List<PublicBookingHours>();
        foreach (var location in new[] { "BK", "BE" })
            foreach (var day in new[] { 1, 2, 3, 4, 5, 6 })
                hours.Add(new PublicBookingHours(location, day, "09:00", "17:00", 30));
        store.SaveHours(hours);
    }

    private static BookingPromotionAsset DemoImage(StudioPublicBookingCatalogStore store, string session, string name, string alt)
    {
        using var photo = typeof(DemoBookingCatalog).Assembly.GetManifestResourceStream($"Demo.Booking.{name}.webp")!;
        using var bytes = new MemoryStream();
        photo.CopyTo(bytes);
        return store.StageMedia(session, null, BookingPromotionMedia.Prepare("image/webp", bytes.ToArray())) with { AltText = alt };
    }

    private static PublicBookingSessionType Session(
        string id, string name, string description, string category, int duration, long price, long deposit,
        IReadOnlyList<string> locations, int photographers = 1) =>
        new(id, name, description, duration, 15, 10, price, deposit, "JMD", locations,
            new Dictionary<string, int> { ["Photographer"] = photographers }, true, true, null, category);
}
